import { app, shell, BrowserWindow, ipcMain, Notification, dialog } from 'electron'
import { join, basename, extname } from 'path'
import path from 'node:path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import dgram from 'node:dgram'
import net from 'node:net'
import fs from 'node:fs'
import * as http from 'node:http'

// ── Persistencia simple con JSON nativo (sin electron-store) ──────────────────
const configPath = path.join(app.getPath('userData'), 'config.json')

function readConfig(): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf-8'))
  } catch {
    return {}
  }
}

function writeConfig(data: Record<string, any>): void {
  try {
    fs.writeFileSync(configPath, JSON.stringify(data, null, 2), 'utf-8')
  } catch (err) {
    console.error('[Config] Error guardando:', err)
  }
}
// ─────────────────────────────────────────────────────────────────────────────

let mainWindow: BrowserWindow | null = null
let currentFileMeta = { name: 'archivo.bin', size: 0 }
let pendingFile: { buffer: Buffer; name: string; targetIp: string } | null = null
// Ruta final del archivo entrante que el usuario ya aceptó (null = no hay ninguno aceptado)
let incomingTargetPath: string | null = null

// Alias persistido: se carga del disco al arrancar
let deviceAlias: string = readConfig().deviceAlias || 'Mi PC'

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true
    }
  })
  mainWindow.on('ready-to-show', () => mainWindow?.show())
  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow?.webContents.send('load-alias', deviceAlias)
    initUDPServer()
    initTCPServer()
    initHTTPServer()
  })
}

function initUDPServer(): void {
  const udpServer = dgram.createSocket('udp4')
  const UDP_PORT = 53317

  udpServer.on('listening', () => {
    const address = udpServer.address()
    console.log(`[UDP] Servidor escuchando en ${address.address}:${address.port}`)
    mainWindow?.webContents.send('server-status', true)
  })

  udpServer.on('message', (msg, rinfo) => {
    const rawMessage = msg.toString().trim()
    const responseMessage = JSON.stringify({ type: 'BEACON_RESPONSE', alias: deviceAlias, deviceType: 'desktop' })

    if (rawMessage === 'DISCOVER_LOCALSEND' || rawMessage.includes('DISCOVER')) {
      udpServer.send(responseMessage, rinfo.port, rinfo.address)
      mainWindow?.webContents.send('device-discovered', { alias: 'Celular Detectado', ip: rinfo.address, deviceType: 'mobile' })
      return
    }
    try {
      const data = JSON.parse(rawMessage)
      if (data.type === 'BEACON_DISCOVER') {
        mainWindow?.webContents.send('device-discovered', {
          alias: data.alias || 'Dispositivo Móvil',
          ip: rinfo.address,
          deviceType: data.deviceType || 'mobile'
        })
        udpServer.send(responseMessage, rinfo.port, rinfo.address)
      }
    } catch {
      console.error('[UDP] No se pudo parsear como JSON.')
    }
  })

  udpServer.on('error', (err) => {
    console.error(`[UDP] Error: ${err.message}`)
    mainWindow?.webContents.send('server-status', false)
    udpServer.close()
  })

  udpServer.bind(UDP_PORT)
}

// ── Confirmación de archivo entrante ──────────────────────────────────────────

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${value.toFixed(1)} ${units[i]}`
}

async function askToAcceptFile(fileName: string, fileSize: number, senderAlias: string): Promise<boolean> {
  if (!mainWindow) return false
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()

  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Archivo entrante',
    message: `${senderAlias} quiere enviarte un archivo`,
    detail: `${fileName}\nTamaño: ${formatBytes(fileSize)}`,
    buttons: ['Aceptar', 'Rechazar'],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  })
  return response === 0
}

// ── Detector de cortes de conexión ────────────────────────────────────────────
// Si durante una transferencia no se mueve ningún dato por STALL_WARNING_MS, se avisa en la
// interfaz con una cuenta regresiva. Si los datos vuelven, el aviso desaparece y la transferencia
// sigue sola. Si pasan STALL_CANCEL_AFTER_MS más sin datos, se cancela.

const STALL_WARNING_MS = 4_000
const STALL_CANCEL_AFTER_MS = 60_000
const STALL_TIMEOUT_MS = STALL_WARNING_MS + STALL_CANCEL_AFTER_MS

function startStallWatchdog(fileName: string, onTimeout: () => void): { ping: () => void; stop: () => void } {
  let lastActivity = Date.now()
  let warned = false

  const timer = setInterval(() => {
    const idle = Date.now() - lastActivity
    if (idle >= STALL_TIMEOUT_MS) {
      clearInterval(timer)
      mainWindow?.webContents.send('connection-status', { state: 'cancelled', fileName })
      onTimeout()
    } else if (idle >= STALL_WARNING_MS) {
      warned = true
      mainWindow?.webContents.send('connection-status', {
        state: 'stalled',
        fileName,
        secondsLeft: Math.ceil((STALL_TIMEOUT_MS - idle) / 1000)
      })
    }
  }, 1000)

  return {
    // Llamar cada vez que se mueven datos
    ping: () => {
      lastActivity = Date.now()
      if (warned) {
        warned = false
        mainWindow?.webContents.send('connection-status', { state: 'restored', fileName })
      }
    },
    stop: () => clearInterval(timer)
  }
}

// ── Helpers de colisión ───────────────────────────────────────────────────────

async function resolveCollision(targetPath: string, fileName: string): Promise<string | null> {
  if (!fs.existsSync(targetPath)) return targetPath
  if (!mainWindow) return null

  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Archivo duplicado',
    message: `"${fileName}" ya existe en Descargas.`,
    detail: '¿Qué querés hacer?',
    buttons: ['Reemplazar', 'Mantener ambos', 'Omitir'],
    defaultId: 1,
    cancelId: 2
  })

  if (response === 0) {
    return targetPath
  } else if (response === 1) {
    const ext = extname(fileName)
    const base = basename(fileName, ext)
    const dir = targetPath.replace(fileName, '')
    let counter = 1
    let newPath = join(dir, `${base} (${counter})${ext}`)
    while (fs.existsSync(newPath)) {
      counter++
      newPath = join(dir, `${base} (${counter})${ext}`)
    }
    return newPath
  } else {
    return null
  }
}

// ── IPC ───────────────────────────────────────────────────────────────────────

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.electron')
  app.on('browser-window-created', (_, window) => optimizer.watchWindowShortcuts(window))

  ipcMain.on('ping', () => console.log('pong'))

  ipcMain.on('set-alias', (_event, alias: string) => {
    deviceAlias = alias || 'Mi PC'
    writeConfig({ ...readConfig(), deviceAlias })
    console.log(`[ALIAS] Guardado: "${deviceAlias}"`)
  })

ipcMain.on('send-file-to-device', (_event, data) => {
  const { fileBytes, fileName, targetIp } = data
  const fileBuffer = Buffer.from(fileBytes)
  
  // Limpiamos cualquier prefijo IPv6 raro si viniera formateado
  const cleanTargetIp = targetIp.replace(/^.*:/, '')
  
  console.log(`[SEND] "${fileName}" listo exclusivamente para la IP: ${cleanTargetIp}`)
  
  // Guardamos la IP destino junto al buffer
  pendingFile = { buffer: fileBuffer, name: fileName, targetIp: cleanTargetIp }
  mainWindow?.webContents.send('transfer-progress', { percentage: 0, speed: '—', eta: 0, fileName })

  const udpNotify = dgram.createSocket('udp4')
  const msg = JSON.stringify({ type: 'FILE_AVAILABLE', alias: deviceAlias, fileName, fileSize: fileBuffer.length })
  
  udpNotify.send(msg, 53317, cleanTargetIp, (err) => {
    if (err) console.error('[UDP Notify] Error:', err.message)
    udpNotify.close()
  })
})

  createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
})

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })

// ── TCP ───────────────────────────────────────────────────────────────────────

function initTCPServer(): void {
  const TCP_PORT = 53318
  const tcpServer = net.createServer((socket) => {
    console.log(`[TCP] Conexión desde: ${socket.remoteAddress}`)
    let receivedBytes = 0
    const downloadFolder = app.getPath('downloads')
    const initialPath = join(downloadFolder, currentFileMeta.name)

    resolveCollision(initialPath, currentFileMeta.name).then((resolvedPath) => {
      if (!resolvedPath) {
        console.log('[TCP] Transferencia omitida por el usuario.')
        socket.destroy()
        mainWindow?.webContents.send('transfer-error', 'omitido')
        return
      }

      const finalFileName = basename(resolvedPath)
      const writeStream = fs.createWriteStream(resolvedPath)
      const startTime = Date.now()
      let lastTime = startTime
      let lastBytes = 0

      socket.on('data', (chunk) => {
        receivedBytes += chunk.length
        const canWrite = writeStream.write(chunk)
        if (!canWrite) { socket.pause(); writeStream.once('drain', () => socket.resume()) }

        const now = Date.now()
        if (now - lastTime > 400) {
          const timePassed = (now - startTime) / 1000
          const bytesSinceLast = receivedBytes - lastBytes
          const speedMBs = bytesSinceLast / (1024 * 1024) / ((now - lastTime) / 1000)
          const percentage = Math.min(100, Math.round((receivedBytes / (currentFileMeta.size || 1)) * 100))
          const remainingBytes = currentFileMeta.size - receivedBytes
          const avgSpeed = receivedBytes / timePassed
          const etaSeconds = avgSpeed > 0 ? Math.round(remainingBytes / avgSpeed) : 0
          mainWindow?.webContents.send('transfer-progress', { percentage, speed: speedMBs.toFixed(2), eta: etaSeconds, fileName: finalFileName })
          lastTime = now
          lastBytes = receivedBytes
        }
      })

      socket.on('end', () => writeStream.end())

      writeStream.on('finish', () => {
        console.log(`[TCP] Guardado en: ${resolvedPath}`)
        mainWindow?.webContents.send('transfer-complete', resolvedPath)
        new Notification({ title: 'LocalSend - Recibido', body: `"${finalFileName}" guardado correctamente.` }).show()
      })

      socket.on('error', (err) => {
        writeStream.end()
        const isRecoverable = err.message.includes('ECONNRESET') || err.message.includes('ETIMEDOUT')
        mainWindow?.webContents.send('transfer-error', isRecoverable ? `recoverable:${err.message}` : `fatal:${err.message}`)
      })
    })
  })

  tcpServer.listen(TCP_PORT, '0.0.0.0', () => console.log(`[TCP] Activo en puerto ${TCP_PORT}`))
}

// ── HTTP ──────────────────────────────────────────────────────────────────────

function initHTTPServer(): void {
  const HTTP_PORT = 53319
  const httpServer = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return }

    // Obtenemos la IP limpia del cliente que hace la consulta HTTP
    const clientIp = (req.socket.remoteAddress || '').replace(/^.*:/, '')

    // PING (Mantenelo igual, solo usa clientIp que ya está limpia)
    if (req.url?.startsWith('/ping') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ type: 'BEACON_RESPONSE', alias: deviceAlias, deviceType: 'desktop' }))
      try {
        const clientAlias = new URL(req.url, 'http://localhost').searchParams.get('alias') || 'Celular'
        mainWindow?.webContents.send('device-discovered', { alias: clientAlias, ip: clientIp, deviceType: 'mobile' })
      } catch (err) { console.error('[HTTP] Error en ping:', err) }
    }

    // PENDING (Modificado para validar IP)
    else if (req.url === '/pending' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      
      // SOLO devolvemos los datos del archivo si la IP que consulta coincide con la IP destino
      if (pendingFile && pendingFile.targetIp === clientIp) {
        res.end(JSON.stringify({ fileName: pendingFile.name, fileSize: pendingFile.buffer.length }))
      } else {
        res.end(JSON.stringify({}))
      }
    }

// REJECT (Nuevo endpoint para cuando el celular rechaza el archivo)
    else if (req.url === '/reject' && req.method === 'POST') {
      if (pendingFile && pendingFile.targetIp === clientIp) {
        console.log(`[HTTP] El celular (${clientIp}) rechazó el archivo: "${pendingFile.name}"`)
        pendingFile = null // Destruimos el archivo en memoria
        
        // Avisamos a la UI de Electron que fue cancelado/rechazado
        mainWindow?.webContents.send('transfer-error', 'rechazado')
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'OK' }))
    }

    // SEND
    else if (req.url === '/send' && req.method === 'GET') {
      if (!pendingFile || pendingFile.targetIp !== clientIp) { 
        res.writeHead(404)
        res.end(JSON.stringify({ error: 'No hay archivos para este dispositivo' }))
        return 
      }
      const { buffer, name } = pendingFile
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': buffer.length })
      const CHUNK = 64 * 1024
      let sent = 0
      let settled = false // true cuando el envío terminó, falló o se canceló

      const watchdog = startStallWatchdog(name, () => {
        if (settled) return
        settled = true
        pendingFile = null // el envío queda cancelado: el celular ya no lo ve como pendiente
        console.log(`[HTTP] Envío cancelado por falta de conexión: ${name}`)
        res.destroy()
      })

      // Si el celular corta la conexión antes de terminar, se limpia y se avisa (antes seguía "enviando" al vacío)
      res.on('close', () => {
        if (settled) return
        settled = true
        watchdog.stop()
        pendingFile = null
        mainWindow?.webContents.send('transfer-error', 'recoverable:La conexión se cerró antes de terminar (ECONNRESET)')
      })

      const sendChunk = (offset: number) => {
        if (settled) return
        if (offset >= buffer.length) {
          settled = true
          watchdog.stop()
          pendingFile = null
          mainWindow?.webContents.send('transfer-progress', { percentage: 100, speed: '0', eta: 0, fileName: name })
          mainWindow?.webContents.send('transfer-complete', '')
          new Notification({ title: 'LocalSend - Envío Exitoso', body: `"${name}" descargado por el celular.` }).show()
          res.end()
          return
        }
        const slice = buffer.subarray(offset, offset + CHUNK)
        sent += slice.length
        mainWindow?.webContents.send('transfer-progress', { percentage: Math.min(99, Math.round((sent / buffer.length) * 100)), speed: '—', eta: 0, fileName: name })
        res.write(slice, (err) => {
          if (err) return // la conexión se cerró: lo maneja el evento 'close'
          watchdog.ping()
          sendChunk(offset + CHUNK)
        })
      }
      sendChunk(0)
    }

    // META
    else if (req.url === '/meta' && req.method === 'POST') {
      const contentType = req.headers['content-type'] || ''

      if (contentType.includes('application/json')) {
        let body = ''
        req.on('data', (chunk) => { body += chunk })
        req.on('end', async () => {
          let data: any
          try {
            data = JSON.parse(body)
          } catch {
            res.writeHead(400)
            res.end(JSON.stringify({ error: 'JSON inválido' }))
            return
          }

          const fileInfo =
            data.files && Object.keys(data.files).length > 0 ? data.files[Object.keys(data.files)[0]] : data
          const meta = { name: basename(fileInfo.name || 'archivo.bin'), size: fileInfo.size || 0 }
          const senderAlias = data.senderAlias || 'Un dispositivo'

          // Preguntamos al usuario antes de responder: el celular queda esperando la respuesta
          const accepted = await askToAcceptFile(meta.name, meta.size, senderAlias)

          res.writeHead(200, { 'Content-Type': 'application/json' })
          if (!accepted) {
            incomingTargetPath = null
            console.log(`[HTTP] Archivo rechazado por el usuario: ${meta.name}`)
            res.end(JSON.stringify({ status: 'REJECTED' }))
            return
          }

          // Si ya existe en Descargas, se pregunta ACÁ (antes de que el celular empiece a subir),
          // así la subida no queda frenada esperando el cartel y el detector no la toma por un corte.
          const resolvedPath = await resolveCollision(join(app.getPath('downloads'), meta.name), meta.name)
          if (!resolvedPath) {
            incomingTargetPath = null
            mainWindow?.webContents.send('transfer-error', 'omitido')
            res.end(JSON.stringify({ status: 'SKIPPED' }))
            return
          }

          currentFileMeta = meta
          incomingTargetPath = resolvedPath
          console.log(`[HTTP] Meta aceptada: ${meta.name} (${meta.size} bytes)`)
          res.end(JSON.stringify({ status: 'ACCEPTED' }))
        })
      } else {
        // Solo se recibe el archivo si el usuario lo aceptó en el paso anterior
        if (!incomingTargetPath) {
          req.resume()
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Archivo no aceptado' }))
          return
        }
        const resolvedPath = incomingTargetPath
        incomingTargetPath = null
        const fileName = basename(resolvedPath)

        console.log(`[HTTP] Recibiendo: ${fileName}`)
        let receivedBytes = 0
        let chunks: Buffer[] = []
        // true cuando la recepción ya terminó, falló o se canceló (evita avisar dos veces)
        let settled = false

        // El archivo NO se crea en disco hasta tener todos los datos: si la conexión se corta
        // o se cancela, no queda ningún archivo dañado (ni uno vacío).
        const watchdog = startStallWatchdog(fileName, () => {
          if (settled) return
          settled = true
          chunks = []
          console.log(`[HTTP] Recepción cancelada por falta de conexión: ${fileName}`)
          req.destroy()
        })

        const fail = (message: string): void => {
          if (settled) return
          settled = true
          watchdog.stop()
          chunks = []
          if (!res.headersSent && !res.destroyed) { res.writeHead(500); res.end() }
          const isRecoverable = message.includes('ECONNRESET') || message.includes('ETIMEDOUT') || message.includes('aborted')
          mainWindow?.webContents.send('transfer-error', isRecoverable ? `recoverable:${message}` : `fatal:${message}`)
        }

        req.on('data', (chunk) => {
          if (settled) return
          watchdog.ping()
          receivedBytes += chunk.length
          chunks.push(chunk)
          const percentage = Math.min(100, Math.round((receivedBytes / (currentFileMeta.size || 1024 * 1024)) * 100))
          mainWindow?.webContents.send('transfer-progress', { percentage, speed: '—', eta: 0, fileName })
        })

        req.on('end', () => {
          if (settled) return
          settled = true
          watchdog.stop()

          const fullBuffer = Buffer.concat(chunks)
          chunks = []
          let content = fullBuffer
          const sepIdx = fullBuffer.indexOf(Buffer.from('\r\n\r\n'))
          if (sepIdx !== -1 && contentType.includes('multipart')) {
            const start = sepIdx + 4
            const boundaryStr = contentType.split('boundary=')[1]
            let endIdx = fullBuffer.length
            if (boundaryStr) {
              const lastIdx = fullBuffer.lastIndexOf(Buffer.from('--' + boundaryStr))
              if (lastIdx > start) endIdx = lastIdx - 2
            }
            content = fullBuffer.subarray(start, endIdx)
          }

          const writeStream = fs.createWriteStream(resolvedPath)
          writeStream.on('finish', () => {
            mainWindow?.webContents.send('transfer-complete', resolvedPath)
            new Notification({ title: 'LocalSend - Recibido', body: `"${fileName}" guardado en Descargas.` }).show()
            if (!res.destroyed) {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ status: 'SUCCESS' }))
            }
          })
          writeStream.on('error', (err) => {
            fs.rm(resolvedPath, { force: true }, () => {}) // no dejar un archivo a medias (ej: disco lleno)
            mainWindow?.webContents.send('transfer-error', `fatal:${err.message}`)
            if (!res.destroyed) { res.writeHead(500); res.end() }
          })
          writeStream.end(content)
        })

        req.on('error', (err) => fail(err.message))
        // Si el celular corta la conexión antes de terminar, 'close' llega sin 'end'
        req.on('close', () => fail('La conexión se cerró antes de terminar (aborted)'))
      }
    } else {
      res.writeHead(404); res.end()
    }
  })

  httpServer.listen(HTTP_PORT, '0.0.0.0', () => console.log(`[HTTP] Servidor en puerto ${HTTP_PORT}`))
}
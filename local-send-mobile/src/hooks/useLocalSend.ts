import { useState, useEffect, useRef } from 'react'
import { Alert } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import * as DocumentPicker from 'expo-document-picker'
import * as ImagePicker from 'expo-image-picker'
import * as Haptics from 'expo-haptics'
import * as FileSystemLegacy from 'expo-file-system/legacy'

export interface DiscoveredDevice { alias: string; ip: string; deviceType: string }
export interface SelectedFile { name: string; size: number; uri: string; isImage: boolean; mimeType?: string }
export interface IncomingFile { name: string; size: number; ip: string }

// ── Helpers de subred ─────────────────────────────────────────────────────────

const MAX_BLOCKS = 24 // bloques /24 a escanear: el propio + los 23 más cercanos

// Devuelve los bloques /24 ("10.56.5.") a escanear. El propio va primero y después los
// vecinos por cercanía (…4, …6, …3, …7), porque en redes escolares las PCs suelen estar
// en otra subred ruteada que la del teléfono, así que la máscara sola no alcanza.
function getScanBlocks(ip: string): string[] {
  const [a, b, c] = ip.split('.').map(Number)
  const prefix = `${a}.${b}.`
  const blocks = [`${prefix}${c}.`]
  for (let d = 1; blocks.length < MAX_BLOCKS && d <= 255; d++) {
    if (c - d >= 0 && blocks.length < MAX_BLOCKS) blocks.push(`${prefix}${c - d}.`)
    if (c + d <= 255 && blocks.length < MAX_BLOCKS) blocks.push(`${prefix}${c + d}.`)
  }
  return blocks
}

const SCAN_BATCH_SIZE = 60
const PING_TIMEOUT_MS = 800

// Detector de cortes: si durante una transferencia no se mueven datos por STALL_WARNING_MS se
// muestra el aviso con cuenta regresiva; si vuelven, el aviso desaparece y la transferencia sigue;
// si pasan STALL_CANCEL_AFTER_MS más sin datos, se cancela.
const STALL_WARNING_MS = 4_000
const STALL_CANCEL_AFTER_MS = 60_000
const STALL_TIMEOUT_MS = STALL_WARNING_MS + STALL_CANCEL_AFTER_MS

// ─────────────────────────────────────────────────────────────────────────────

export function useLocalSend() {
  const [isWifi, setIsWifi] = useState<boolean | null>(null)
  const [wifiLost, setWifiLost] = useState(false)
  const [loading, setLoading] = useState(false)
  const [devices, setDevices] = useState<DiscoveredDevice[]>([])
  const [localIp, setLocalIp] = useState('')
  const [subnet, setSubnet] = useState('')

  const [selectedFile, setSelectedFile] = useState<SelectedFile | null>(null)
  const [sending, setSending] = useState(false)
  const [sendProgress, setSendProgress] = useState(0)

  const [incomingFile, setIncomingFile] = useState<IncomingFile | null>(null)
  const [receiving, setReceiving] = useState(false)
  const [receiveProgress, setReceiveProgress] = useState(0)

  const [alias, setAlias] = useState('Mi Celular')

  // Vigilancia de cortes durante una transferencia
  const [watching, setWatching] = useState(false)
  const [connectionIssue, setConnectionIssue] = useState<{ secondsLeft: number } | null>(null)
  const lastActivityRef = useRef(Date.now())
  const cancelTransferRef = useRef<(() => void) | null>(null)
  const markActivity = () => { lastActivityRef.current = Date.now() }

  useEffect(() => {
    if (!watching) {
      setConnectionIssue(null)
      return
    }
    const timer = setInterval(() => {
      const idle = Date.now() - lastActivityRef.current
      if (idle >= STALL_TIMEOUT_MS) {
        clearInterval(timer)
        setConnectionIssue(null)
        cancelTransferRef.current?.()
      } else if (idle >= STALL_WARNING_MS) {
        setConnectionIssue({ secondsLeft: Math.ceil((STALL_TIMEOUT_MS - idle) / 1000) })
      } else {
        setConnectionIssue(null)
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [watching])

  // 1. Validar red
  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      const connected = state.isConnected && state.type === 'wifi'
      if (isWifi === true && !connected) {
        // Si había una transferencia en curso NO se corta acá: se muestra el aviso con cuenta
        // regresiva y se reanuda si el Wi-Fi vuelve (o se cancela a los 60 s, ver el detector).
        setWifiLost(true)
      }
      if (connected && wifiLost) setWifiLost(false)
      setIsWifi(connected)

      if (connected && state.details && 'ipAddress' in state.details) {
        setLocalIp(state.details.ipAddress as string)
        setSubnet(('subnet' in state.details && (state.details.subnet as string)) || '')
      }
    })
    return () => unsubscribe()
  }, [isWifi, wifiLost])

  // 2. Polling
  useEffect(() => {
    if (devices.length === 0) return
    const interval = setInterval(async () => {
      if (receiving || incomingFile) return
      for (const device of devices) {
        try {
          const controller = new AbortController()
          const timeoutId = setTimeout(() => controller.abort(), 1500)
          const res = await fetch(`http://${device.ip}:53319/pending`, { signal: controller.signal })
          clearTimeout(timeoutId)
          const data = await res.json()
          if (data.fileName) {
            setIncomingFile({ name: data.fileName, size: data.fileSize, ip: device.ip })
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
            break
          }
        } catch (_) {}
      }
    }, 3000)
    return () => clearInterval(interval)
  }, [devices, receiving, incomingFile])

  // 3. Escaneo (toda la subred del teléfono, en lotes)
  const scanNetwork = async () => {
    if (!localIp) return
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
    setLoading(true)
    setDevices([])

    const targets = getScanBlocks(localIp).flatMap((block) =>
      Array.from({ length: 254 }, (_, i) => `${block}${i + 1}`)
    )

    for (let i = 0; i < targets.length; i += SCAN_BATCH_SIZE) {
      await Promise.all(targets.slice(i, i + SCAN_BATCH_SIZE).map(pingDevice))
    }
    setLoading(false)
  }

  const pingDevice = (targetIp: string): Promise<void> => {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), PING_TIMEOUT_MS)
    return fetch(`http://${targetIp}:53319/ping?alias=${encodeURIComponent(alias)}`, { method: 'GET', signal: controller.signal })
      .then(res => res.json())
      .then(data => {
        clearTimeout(timeoutId)
        if (data.type === 'BEACON_RESPONSE') {
          setDevices(prev => {
            if (prev.some(d => d.ip === targetIp)) return prev
            return [...prev, { alias: data.alias, ip: targetIp, deviceType: data.deviceType }]
          })
        }
      })
      .catch(() => clearTimeout(timeoutId))
  }

  // 3b. Conexión manual por IP (para redes con subredes ruteadas)
  const connectToIp = async (rawIp: string): Promise<boolean> => {
    const ip = rawIp.trim()
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false
    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 4000)
      const res = await fetch(`http://${ip}:53319/ping?alias=${encodeURIComponent(alias)}`, { signal: controller.signal })
      clearTimeout(timeoutId)
      const data = await res.json()
      if (data.type !== 'BEACON_RESPONSE') return false
      setDevices(prev => {
        if (prev.some(d => d.ip === ip)) return prev
        return [...prev, { alias: data.alias, ip, deviceType: data.deviceType }]
      })
      return true
    } catch (_) {
      return false
    }
  }

  // 4. Archivos
  const pickDocument = async () => {
    const result = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true })
    if (!result.canceled && result.assets?.[0]) {
      const asset = result.assets[0]
      setSelectedFile({
        name: asset.name,
        size: asset.size || 0,
        uri: asset.uri,
        isImage: /\.(jpg|jpeg|png|gif|webp|heic)$/i.test(asset.name),
        mimeType: asset.mimeType || undefined
      })
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    }
  }

  const pickFromGallery = async () => {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (status !== 'granted') {
      Alert.alert('Permiso requerido', 'Necesitamos acceso a la galería.')
      return
    }
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], quality: 0.9 })
    if (!result.canceled && result.assets?.[0]) {
      const asset = result.assets[0]
      setSelectedFile({
        name: asset.fileName || `IMG_${Date.now()}.jpg`,
        size: asset.fileSize || 0,
        uri: asset.uri,
        isImage: asset.type === 'image',
        mimeType: asset.mimeType || undefined
      })
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    }
  }

  // 5. Envío y Descarga
  const sendFileToDevice = async (targetIp: string) => {
    if (!selectedFile) return
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    setSending(true)
    setSendProgress(0)
    try {
      const metaResponse = await fetch(`http://${targetIp}:53319/meta`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: selectedFile.name, size: selectedFile.size, senderAlias: alias })
      })
      const metaData = await metaResponse.json()
      if (metaData.status !== 'ACCEPTED') {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
        Alert.alert('Rechazado', 'La PC rechazó el envío.')
        setSending(false)
        return
      }
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `http://${targetIp}:53319/meta`)
      xhr.upload.addEventListener('progress', (e) => {
        markActivity()
        if (e.lengthComputable) setSendProgress(Math.round((e.loaded / e.total) * 100))
      })
      xhr.onload = () => {
        setWatching(false)
        setSending(false)
        if (xhr.status < 200 || xhr.status >= 300) {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
          Alert.alert('❌ Error', 'La PC no pudo guardar el archivo.')
          return
        }
        setSelectedFile(null)
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
        Alert.alert('✅ Enviado', '¡Archivo enviado con éxito!')
      }
      xhr.onerror = () => {
        setWatching(false)
        setSending(false)
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
        Alert.alert('❌ Error', 'Error en la transferencia de red.')
      }
      // xhr.abort() solo lo llama el detector al cumplirse el minuto sin conexión
      xhr.onabort = () => {
        setWatching(false)
        setSending(false)
        setSendProgress(0)
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
        Alert.alert('⏱️ Envío cancelado', 'La conexión no volvió en 1 minuto. El archivo no se guardó en la PC y sigue seleccionado para reintentar.')
      }
      cancelTransferRef.current = () => xhr.abort()
      const formData = new FormData()
      formData.append('file', { uri: selectedFile.uri, name: selectedFile.name, type: selectedFile.mimeType || 'application/octet-stream' } as any)
      markActivity()
      setWatching(true)
      xhr.send(formData)
    } catch (error) {
      setSending(false)
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      Alert.alert('❌ Desconectado', 'No se pudo comunicar con la PC.')
    }
  }

  const downloadFile = async () => {
    if (!incomingFile) return
    setReceiving(true)
    setReceiveProgress(0)
    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.open('GET', `http://${incomingFile.ip}:53319/send`)
        xhr.responseType = 'blob'
        xhr.onprogress = (e) => {
          markActivity()
          if (e.lengthComputable) setReceiveProgress(Math.round((e.loaded / e.total) * 50))
        }
        xhr.onload = () => (xhr.status === 200 ? resolve(xhr.response as Blob) : reject(new Error('Error en la descarga')))
        xhr.onerror = () => reject(new Error('Error en la descarga'))
        // Lo llama el detector al cumplirse el minuto sin conexión
        cancelTransferRef.current = () => { xhr.abort(); reject(new Error('timeout')) }
        markActivity()
        setWatching(true)
        xhr.send()
      })
      setWatching(false)
      setReceiveProgress(50)
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve((reader.result as string).split(',')[1])
        reader.onerror = reject
        reader.readAsDataURL(blob)
      })
      setReceiveProgress(80)
      const permissions = await FileSystemLegacy.StorageAccessFramework.requestDirectoryPermissionsAsync()
      if (permissions.granted) {
        const mimeType = incomingFile.name.match(/\.(jpg|jpeg)$/i) ? 'image/jpeg'
          : incomingFile.name.endsWith('.png') ? 'image/png'
          : incomingFile.name.endsWith('.pdf') ? 'application/pdf'
          : incomingFile.name.endsWith('.mp4') ? 'video/mp4'
          : 'application/octet-stream'
        const newUri = await FileSystemLegacy.StorageAccessFramework.createFileAsync(permissions.directoryUri, incomingFile.name, mimeType)
        await FileSystemLegacy.StorageAccessFramework.writeAsStringAsync(newUri, base64, { encoding: 'base64' as any })
        setReceiveProgress(100)
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
        Alert.alert('✅ Guardado', `"${incomingFile.name}" guardado correctamente.`)
      } else {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
        Alert.alert('Permiso denegado', 'No se guardó el archivo.')
      }
      setIncomingFile(null)
    } catch (err) {
      setWatching(false)
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      if ((err as Error)?.message === 'timeout') {
        // El archivo solo se guarda cuando la descarga termina completa: no queda nada a medias
        setIncomingFile(null)
        setReceiveProgress(0)
        Alert.alert('⏱️ Descarga cancelada', 'La conexión no volvió en 1 minuto. No se guardó ningún archivo.')
      } else {
        Alert.alert('❌ Error', 'Fallo al procesar descarga.')
      }
    } finally {
      setReceiving(false)
    }
  }

  return {
    isWifi, wifiLost, connectionIssue, loading, devices, alias, setAlias,
    selectedFile, setSelectedFile, sending, sendProgress,
    incomingFile, setIncomingFile, receiving, receiveProgress,
    scanNetwork, connectToIp, localIp, subnet,
    pickDocument, pickFromGallery, sendFileToDevice, downloadFile
  }
}
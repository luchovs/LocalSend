import { useState, useEffect, useRef } from 'react'

export interface MobileDevice {
  alias: string
  ip: string
  deviceType: string
}

export interface ProgressData {
  fileName: string
  percentage: number
  speed: string
  eta: number
}

interface ConnectionStatus {
  state: 'stalled' | 'restored' | 'cancelled'
  fileName: string
  secondsLeft?: number
}

interface NetworkError {
  message: string
  recoverable: boolean
}

const electronAPI = (window as any).api
const DEFAULT_ALIAS = 'Mi PC'

export function useElectronSend() {
  const [devices, setDevices] = useState<MobileDevice[]>([])
  const [selectedDevice, setSelectedDevice] = useState<MobileDevice | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const [progress, setProgress] = useState<ProgressData | null>(null)
  const [alias, setAlias] = useState<string>(DEFAULT_ALIAS)
  const [editingAlias, setEditingAlias] = useState(false)
  const [aliasInput, setAliasInput] = useState(DEFAULT_ALIAS)
  const [networkError, setNetworkError] = useState<NetworkError | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)
  const lastFileNameRef = useRef('')
  const successTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!electronAPI) return

    electronAPI.onLoadAlias((savedAlias: string) => {
      setAlias(savedAlias)
      setAliasInput(savedAlias)
    })

    electronAPI.onDeviceDiscovered((device: MobileDevice) => {
      setDevices((prev) => {
        if (prev.some((d) => d.ip === device.ip)) return prev
        return [...prev, device]
      })
    })

    electronAPI.onTransferProgress((data: ProgressData) => {
      lastFileNameRef.current = data.fileName
      setProgress(data)
      setNetworkError(null)
      setSuccessMessage(null)
    })

    // filePath viene con la ruta cuando la PC recibió un archivo, y vacío cuando la PC lo envió
    electronAPI.onTransferComplete((filePath: string) => {
      setProgress(null)
      setNetworkError(null)

      const fileName = filePath ? filePath.split(/[\\/]/).pop() : lastFileNameRef.current
      const label = fileName ? `"${fileName}"` : 'El archivo'
      setSuccessMessage(
        filePath ? `${label} se recibió y se guardó en Descargas.` : `${label} se envió correctamente.`
      )
      if (successTimerRef.current) clearTimeout(successTimerRef.current)
      successTimerRef.current = setTimeout(() => setSuccessMessage(null), 6000)
    })

    // Cortes de conexión durante una transferencia: aviso con cuenta regresiva,
    // desaparece solo si la conexión vuelve y se cancela si no vuelve a tiempo
    electronAPI.onConnectionStatus((status: ConnectionStatus) => {
      if (status.state === 'stalled') {
        setNetworkError({
          message: `Se perdió la conexión durante "${status.fileName}". Si no vuelve en ${status.secondsLeft} s, se cancela la transferencia.`,
          recoverable: true
        })
      } else if (status.state === 'restored') {
        setNetworkError(null)
      } else if (status.state === 'cancelled') {
        setProgress(null)
        setNetworkError({
          message: `La conexión no volvió a tiempo. Se canceló "${status.fileName}" y no quedó ningún archivo incompleto.`,
          recoverable: false
        })
      }
    })

    electronAPI.onTransferError((errorMsg: string) => {
      setProgress(null)
      if (errorMsg === 'omitido') return

      if (errorMsg === 'rechazado') {
        setNetworkError({
          message: 'El dispositivo de destino rechazó el archivo entrante.',
          recoverable: true
        })
      } else if (errorMsg.startsWith('recoverable:')) {
        setNetworkError({
          message: 'Se perdió la conexión. Podés reintentar el envío desde el celular.',
          recoverable: true
        })
      } else if (errorMsg.startsWith('fatal:')) {
        setNetworkError({
          message:
            'Error de transferencia. Verificá que ambos dispositivos estén en la misma red y volvé a intentarlo.',
          recoverable: false
        })
      } else {
        setNetworkError({ message: errorMsg, recoverable: false })
      }
    })
  }, [])

  const saveAlias = () => {
    const trimmed = aliasInput.trim() || DEFAULT_ALIAS
    setAlias(trimmed)
    setAliasInput(trimmed)
    electronAPI?.setAlias(trimmed)
    setEditingAlias(false)
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(true)
  }

  const handleDragLeave = () => setIsDragging(false)

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    setNetworkError(null)
    if (!selectedDevice) {
      alert('¡Primero seleccioná un dispositivo de la lista!')
      return
    }
    const files = e.dataTransfer.files
    if (files.length > 0) {
      const file = files[0] as any
      if (electronAPI?.sendFileToDevice) {
        const ab = await file.arrayBuffer()
        electronAPI.sendFileToDevice(Array.from(new Uint8Array(ab)), file.name, selectedDevice.ip)
      }
    }
  }

  return {
    devices,
    selectedDevice,
    setSelectedDevice,
    isDragging,
    progress,
    alias,
    editingAlias,
    setEditingAlias,
    aliasInput,
    setAliasInput,
    networkError,
    setNetworkError,
    successMessage,
    setSuccessMessage,
    saveAlias,
    handleDragOver,
    handleDragLeave,
    handleDrop
  }
}
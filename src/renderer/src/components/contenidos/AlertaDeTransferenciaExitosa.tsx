import React from 'react'

type Props = {
  mensaje: string
  onCerrar: () => void
}

export function AlertaDeTransferenciaExitosa({ mensaje, onCerrar }: Props) {
  return (
    <div style={styles.successBox}>
      <span style={{ fontSize: '18px' }}>✅</span>
      <div style={{ flex: 1 }}>
        <div style={styles.title}>Transferencia exitosa</div>
        <div style={styles.message}>{mensaje}</div>
      </div>
      <button style={styles.dismiss} onClick={onCerrar}>
        ✕
      </button>
    </div>
  )
}

const styles = {
  successBox: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '12px',
    padding: '14px 16px',
    borderRadius: '10px',
    border: '1px solid #4CAF50',
    backgroundColor: '#1a2e1a',
    marginBottom: '16px'
  },
  title: { fontWeight: 'bold', color: '#4CAF50', marginBottom: '2px' },
  message: { color: '#a0a0b0', fontSize: '13px' },
  dismiss: {
    background: 'none',
    border: 'none',
    color: '#666',
    cursor: 'pointer',
    fontSize: '16px',
    padding: '0 4px',
    flexShrink: 0
  }
}
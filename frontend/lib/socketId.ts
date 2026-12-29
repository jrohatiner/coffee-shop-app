export interface ActiveSocketRef {
  connected?: boolean
  id?: string
}

let activeSocket: ActiveSocketRef | null = null

export const setActiveSocket = (socket: ActiveSocketRef | null): void => {
  activeSocket = socket
}

export const clearActiveSocket = (socket: ActiveSocketRef): void => {
  if (activeSocket === socket) {
    activeSocket = null
  }
}

export const getActiveSocketId = (): string | null => {
  if (
    activeSocket &&
    activeSocket.connected &&
    typeof activeSocket.id === 'string' &&
    activeSocket.id.trim().length > 0
  ) {
    return activeSocket.id.trim()
  }
  return null
}

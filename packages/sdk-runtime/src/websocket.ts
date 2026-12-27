export interface WebSocketClientOptions {
  headers?: Record<string, string>;
  maxRetries?: number;
  baseDelayMs?: number;
  heartbeatIntervalMs?: number;
  onOpen?: () => void;
  onClose?: () => void;
  onMessage?: (data: string) => void;
  onError?: (err: any) => void;
}

export class WebSocketClient {
  private ws: any = null;
  private active = false;
  private retries = 0;
  private heartbeatTimer: any = null;
  private reconnectTimer: any = null;

  constructor(
    private url: string,
    private options: WebSocketClientOptions = {},
  ) {}

  connect(): void {
    if (this.active) return;
    this.active = true;
    this.retries = 0;
    this.establishConnection();
  }

  disconnect(): void {
    this.active = false;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  send(data: string): void {
    if (this.ws && this.ws.readyState === 1 /* OPEN */) {
      this.ws.send(data);
    } else {
      throw new Error('WebSocket is not open');
    }
  }

  private resolveNodeWs(): any | null {
    if (typeof require === 'function') {
      try {
        return require('ws');
      } catch {
        return null;
      }
    }
    const modApi = (
      globalThis as {
        process?: {
          getBuiltinModule?: (id: string) => { createRequire?: any };
        };
      }
    ).process?.getBuiltinModule?.('node:module');
    if (modApi?.createRequire) {
      try {
        const anchor =
          typeof __filename === 'string'
            ? __filename
            : `${process.cwd()}/package.json`;
        const req = modApi.createRequire(anchor);
        return req('ws');
      } catch {
        return null;
      }
    }
    return null;
  }

  private resolveWsImpl(needsHeaders: boolean): {
    Impl: any;
    isNodeWs: boolean;
  } {
    // Standard WHATWG WebSocket (browsers and Node 22+) does not accept custom
    // handshake headers. Prefer Node `ws` whenever custom headers are supplied.
    if (needsHeaders) {
      const nodeWs = this.resolveNodeWs();
      if (nodeWs) {
        return { Impl: nodeWs, isNodeWs: true };
      }
    }
    const globalWs = (globalThis as any).WebSocket;
    if (globalWs) {
      return { Impl: globalWs, isNodeWs: false };
    }
    const nodeWs = this.resolveNodeWs();
    if (nodeWs) {
      return { Impl: nodeWs, isNodeWs: true };
    }
    throw new Error(
      'No WebSocket implementation available in this environment.',
    );
  }

  private establishConnection(): void {
    if (!this.active) return;

    try {
      const hasHeaders = Boolean(
        this.options.headers && Object.keys(this.options.headers).length > 0,
      );
      const { Impl: WSImpl, isNodeWs } = this.resolveWsImpl(hasHeaders);
      this.ws =
        isNodeWs && hasHeaders
          ? new WSImpl(this.url, { headers: this.options.headers })
          : new WSImpl(this.url);

      this.ws.onopen = () => {
        this.retries = 0;
        this.startHeartbeat();
        this.options.onOpen?.();
      };

      this.ws.onclose = () => {
        this.stopHeartbeat();
        this.options.onClose?.();
        this.handleReconnect();
      };

      this.ws.onerror = (err: any) => {
        this.options.onError?.(err);
      };

      this.ws.onmessage = (event: any) => {
        this.options.onMessage?.(event.data);
      };
    } catch (err) {
      this.options.onError?.(err);
      this.handleReconnect();
    }
  }

  private handleReconnect(): void {
    if (!this.active) return;

    const maxRetries = this.options.maxRetries ?? 5;
    const baseDelay = this.options.baseDelayMs ?? 1000;

    this.retries++;
    if (this.retries > maxRetries) {
      this.active = false;
      this.options.onError?.(
        new Error('Max WebSocket reconnection retries reached'),
      );
      return;
    }

    const delay = baseDelay * Math.pow(2, this.retries - 1);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.establishConnection();
    }, delay);
  }

  private startHeartbeat(): void {
    const interval = this.options.heartbeatIntervalMs ?? 30000;
    this.stopHeartbeat();

    this.heartbeatTimer = setInterval(() => {
      try {
        this.send('ping');
      } catch (err) {
        // Ping failed, close connection to trigger reconnect
        this.ws?.close();
      }
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

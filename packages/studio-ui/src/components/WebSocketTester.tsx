import Editor from '@monaco-editor/react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronRight,
  CircleDot,
  Clock,
  Copy,
  Globe,
  Info,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Plus,
  Radio,
  Search,
  Send,
  Settings,
  Shield,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ReactReduxContext } from 'react-redux';
import { io } from 'socket.io-client';
import { AssertionRule, DiscoveryData, WsLogItem } from '../types';
import { apiFetch, getToken } from '../utils/api';
import { collectAvailableVariables } from '../utils/environment-intellisense';
import {
  substituteRequestVariables,
  type RequestEnvironment,
} from '../utils/request-collections';
import { VariableInput } from './VariableInput';

const SOCKET_IO_PATH_SEGMENT = 'socket.io';

function isSocketIoRoutePath(routePath: string): boolean {
  const pathname = routePath.split('?')[0].replace(/\/+$/, '');
  if (!pathname.startsWith('/')) return pathname === SOCKET_IO_PATH_SEGMENT;
  const segments = pathname.split('/');
  for (let i = 1; i < segments.length; i++) {
    if (segments[i] === SOCKET_IO_PATH_SEGMENT) return true;
  }
  return false;
}

export type WsPayloadType =
  'json' | 'text' | 'xml' | 'yaml' | 'binary' | 'none';

const WS_PAYLOAD_TYPE_OPTIONS: Array<{
  value: WsPayloadType;
  label: string;
}> = [
  { value: 'json', label: 'JSON' },
  { value: 'text', label: 'Plaintext' },
  { value: 'xml', label: 'XML' },
  { value: 'yaml', label: 'YAML' },
  { value: 'binary', label: 'Binary (Base64)' },
  { value: 'none', label: 'None' },
];

export interface WebSocketTesterProps {
  discovery: DiscoveryData;
  prefilledPath?: string;
  onClearPrefill?: () => void;
  environments?: RequestEnvironment[];
  selectedEnvironmentId?: string;
  isDark?: boolean;
}

export interface WsRoute {
  path: string;
  schema?: {
    message?: any;
    [key: string]: any;
  };
}

export interface RecordedMessage {
  type: 'sent' | 'received';
  delay: number;
  content: string;
  event?: string | null;
  payload?: any;
}

export type WsComposerTab =
  'message' | 'headers' | 'params' | 'auth' | 'settings';

export interface WsHeader {
  key: string;
  value: string;
  enabled: boolean;
}

export interface WsParam {
  key: string;
  value: string;
  enabled: boolean;
}

export type WsAuthType = 'none' | 'bearer' | 'basic' | 'apikey';

export interface WsSettings {
  connectionTimeout: number; // in seconds, default 10
  autoReconnect: boolean; // default false
  maxReconnectAttempts: number; // default 5
  reconnectInterval: number; // in ms, default 3000
  heartbeatEnabled: boolean; // default false
  heartbeatInterval: number; // in seconds, default 25
  heartbeatPayload: string; // default '{"type":"ping"}'
  socketIoTransports: 'all' | 'websocket' | 'polling'; // default 'all'
  socketIoPath: string; // default '/socket.io'
  subprotocols: string; // comma-separated, default ''
  forwardHeadersToQueryParams: boolean; // default true
  useStudioProxy: boolean; // default true
  maxLogFrames: number; // default 500
  autoScrollLogs: boolean; // default true
  hideHeartbeatFrames: boolean; // default false
}

export const WebSocketTester: React.FC<WebSocketTesterProps> = ({
  discovery,
  prefilledPath = '',
  onClearPrefill,
  environments: propEnvironments,
  selectedEnvironmentId: propSelectedEnvironmentId,
  isDark = true,
}) => {
  // Safe Redux fallback (works inside Provider in App and standalone in test runners)
  const reduxContext = useContext(ReactReduxContext);
  const storeState = reduxContext?.store?.getState?.();
  const currentEnvironments: RequestEnvironment[] =
    propEnvironments || storeState?.environments?.environments || [];
  const activeEnvironmentId: string =
    propSelectedEnvironmentId ||
    storeState?.environments?.selectedEnvironmentId ||
    '';

  const availableVariables = useMemo(
    () =>
      collectAvailableVariables(
        currentEnvironments,
        activeEnvironmentId,
        discovery?.env,
      ),
    [currentEnvironments, activeEnvironmentId, discovery?.env],
  );
  const availableVariablesRef = useRef(availableVariables);
  availableVariablesRef.current = availableVariables;

  const initialBaseUrl =
    discovery?.appBaseUrl ||
    discovery?.config?.appBaseUrl ||
    'http://localhost:3000';
  const initialHostPart = initialBaseUrl.replace(/^https?:\/\//, '');

  const [wsRoutes, setWsRoutes] = useState<WsRoute[]>([]);
  const [appBaseUrl, setAppBaseUrl] = useState(initialBaseUrl);
  const [selectedRoutePath, setSelectedRoutePath] = useState('');
  const [urlInput, setUrlInput] = useState(`ws://${initialHostPart}/ws`);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [trafficCollapsed, setTrafficCollapsed] = useState(false);
  const [protocol, setProtocol] = useState<'ws' | 'socketio'>('ws');
  const [connStatus, setConnStatus] = useState<
    'disconnected' | 'connecting' | 'connected' | 'error'
  >('disconnected');
  const connStatusRef = useRef(connStatus);
  connStatusRef.current = connStatus;

  const [logs, setLogs] = useState<WsLogItem[]>([]);
  const [frameFilter, setFrameFilter] = useState<
    'all' | 'in' | 'out' | 'assertion'
  >('all');
  const [searchWsQuery, setSearchWsQuery] = useState('');
  const [copiedPayload, setCopiedPayload] = useState(false);
  const [mobileWsPane, setMobileWsPane] = useState<
    'routes' | 'composer' | 'traffic'
  >('composer');

  // Sub-Navigation Tabs in Composer
  const [activeComposerTab, setActiveComposerTab] =
    useState<WsComposerTab>('message');

  // Message Sending & Payload Types
  const [eventName, setEventName] = useState('message');
  const [messagePayload, setMessagePayload] = useState(
    '{\n  "event": "message",\n  "data": {}\n}',
  );
  const [payloadType, setPayloadType] = useState<WsPayloadType>('json');
  const editorRef = useRef<any>(null);
  const monacoRef = useRef<any>(null);
  const monacoDisposablesRef = useRef<Array<{ dispose: () => void }>>([]);
  const handleSendMessageRef = useRef<() => void>(() => {});

  // Headers State
  const [headers, setHeaders] = useState<WsHeader[]>([
    { key: 'User-Agent', value: 'AxiomifyStudio/1.0', enabled: true },
  ]);

  // Query Params State
  const [queryParams, setQueryParams] = useState<WsParam[]>([]);
  const isSyncingParamsRef = useRef(false);

  // Auth State
  const [authType, setAuthType] = useState<WsAuthType>('none');
  const [bearerToken, setBearerToken] = useState('{{token}}');
  const [basicUser, setBasicUser] = useState('');
  const [basicPass, setBasicPass] = useState('');
  const [apiKeyName, setApiKeyName] = useState('X-API-Key');
  const [apiKeyValue, setApiKeyValue] = useState('');
  const [apiKeyLocation, setApiKeyLocation] = useState<'header' | 'query'>(
    'header',
  );

  // Settings State
  const [settings, setSettings] = useState<WsSettings>({
    connectionTimeout: 10,
    autoReconnect: false,
    maxReconnectAttempts: 5,
    reconnectInterval: 3000,
    heartbeatEnabled: false,
    heartbeatInterval: 25,
    heartbeatPayload: '{\n  "type": "ping"\n}',
    socketIoTransports: 'all',
    socketIoPath: '/socket.io',
    subprotocols: '',
    forwardHeadersToQueryParams: true,
    useStudioProxy: true,
    maxLogFrames: 500,
    autoScrollLogs: true,
    hideHeartbeatFrames: false,
  });

  // Counters & Diagnostic Info
  const [framesSentCount, setFramesSentCount] = useState(0);
  const [framesRecvCount, setFramesRecvCount] = useState(0);
  const [activeSocketId, setActiveSocketId] = useState<string | null>(null);

  // Timers and Lifetime Refs
  const connTimeoutRef = useRef<any>(null);
  const reconnectTimerRef = useRef<any>(null);
  const reconnectAttemptsRef = useRef<number>(0);
  const heartbeatIntervalRef = useRef<any>(null);
  const manualDisconnectRef = useRef<boolean>(false);

  // Socket Rooms
  const [roomName, setRoomName] = useState('');

  // Assertion Rules
  const [rules, setRules] = useState<AssertionRule[]>([]);

  // Session Recording
  const [recording, setRecording] = useState(false);
  const [recordedMessages, setRecordedMessages] = useState<RecordedMessage[]>(
    [],
  );
  const recordStartTimeRef = useRef<number>(0);

  const [selectedFrame, setSelectedFrame] = useState<WsLogItem | null>(null);

  const clientRef = useRef<any>(null);
  const logsContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      monacoDisposablesRef.current.forEach((d) => d.dispose());
      monacoDisposablesRef.current = [];
    };
  }, []);

  useEffect(() => {
    handleSendMessageRef.current = handleSendMessage;
  });

  const binaryStatus = useMemo(() => {
    if (payloadType !== 'binary' || !messagePayload.trim()) return null;
    const clean = messagePayload.replace(/\s+/g, '');
    try {
      const decoded = atob(clean);
      return { valid: true, size: decoded.length };
    } catch {
      return { valid: false, size: 0 };
    }
  }, [payloadType, messagePayload]);

  const handleFormatPayload = () => {
    if (!messagePayload.trim()) return;
    if (payloadType === 'json') {
      try {
        const parsed = JSON.parse(messagePayload);
        setMessagePayload(JSON.stringify(parsed, null, 2));
      } catch (e: any) {
        alert('Cannot format invalid JSON: ' + e.message);
      }
    } else if (payloadType === 'xml') {
      try {
        const formatted = formatXml(messagePayload);
        setMessagePayload(formatted);
      } catch {
        // Keep as-is if parsing fails
      }
    } else if (payloadType === 'binary') {
      const clean = messagePayload.replace(/\s+/g, '');
      try {
        atob(clean);
        setMessagePayload(clean);
      } catch {
        alert('Invalid Base64 binary payload');
      }
    }
  };

  const handleEditorWillMount = (monaco: any) => {
    if (monacoRef.current) return;
    monacoRef.current = monaco;

    // Register {{variable}} completions across supported languages
    ['json', 'plaintext', 'xml', 'yaml'].forEach((lang) => {
      const disp = monaco.languages.registerCompletionItemProvider(lang, {
        triggerCharacters: ['{'],
        provideCompletionItems: (model: any, position: any) => {
          const textUntilPosition = model.getValueInRange({
            startLineNumber: 1,
            startColumn: 1,
            endLineNumber: position.lineNumber,
            endColumn: position.column,
          });

          const word = model.getWordUntilPosition(position);
          const range = {
            startLineNumber: position.lineNumber,
            endLineNumber: position.lineNumber,
            startColumn: word.startColumn,
            endColumn: word.endColumn,
          };

          const suggestions = (availableVariablesRef.current || []).map(
            (v) => ({
              label: `{{${v.key}}}`,
              kind: monaco.languages.CompletionItemKind.Variable,
              detail: v.value ? `Value: ${v.value}` : 'Environment Variable',
              documentation: `Environment: ${v.environmentName || 'Current'}\nValue: ${v.value}`,
              insertText: textUntilPosition.endsWith('{{')
                ? `${v.key}}}`
                : `{{${v.key}}}`,
              range,
            }),
          );

          return { suggestions };
        },
      });
      monacoDisposablesRef.current.push(disp);
    });
  };

  const handleEditorDidMount = (editor: any, monaco: any) => {
    editorRef.current = editor;

    // Bind Ctrl/Cmd + Enter to send message
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      handleSendMessageRef.current();
    });
  };

  // Auto-scroll logs
  useEffect(() => {
    if (settings.autoScrollLogs && logsContainerRef.current) {
      logsContainerRef.current.scrollTop =
        logsContainerRef.current.scrollHeight;
    }
  }, [logs, settings.autoScrollLogs]);

  // Load WS routes
  useEffect(() => {
    fetchWsRoutes();
  }, []);

  // Pre-fill path from navigation click
  useEffect(() => {
    if (prefilledPath && wsRoutes.length > 0) {
      setSelectedRoutePath(prefilledPath);
      handleRouteSelect(prefilledPath);
      if (onClearPrefill) onClearPrefill();
    }
  }, [prefilledPath, wsRoutes]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (heartbeatIntervalRef.current)
        clearInterval(heartbeatIntervalRef.current);
      if (clientRef.current) {
        if (typeof clientRef.current.close === 'function') {
          clientRef.current.close();
        } else if (typeof clientRef.current.disconnect === 'function') {
          clientRef.current.disconnect();
        }
      }
    };
  }, []);

  const fetchWsRoutes = async () => {
    try {
      const res = await apiFetch('/__studio/api/ws/routes');
      if (res.ok) {
        const data = await res.json();
        const base =
          data.appBaseUrl ||
          discovery?.appBaseUrl ||
          discovery?.config?.appBaseUrl ||
          'http://localhost:3000';
        setAppBaseUrl(base);
        const routes: WsRoute[] = data.routes || [];
        setWsRoutes(routes);

        const hostPart = base.replace(/^https?:\/\//, '');
        if (routes.length > 0) {
          const firstPath = routes[0].path;
          const initialProto =
            (routes[0] as any).protocol === 'socketio' ||
            isSocketIoRoutePath(firstPath)
              ? 'socketio'
              : 'ws';
          setProtocol(initialProto);
          setSelectedRoutePath(firstPath);
          const scheme = initialProto === 'socketio' ? 'http://' : 'ws://';
          const formattedPath = firstPath.startsWith('/')
            ? firstPath
            : '/' + firstPath;
          setUrlInput((prev) => {
            if (
              !prev ||
              prev === 'ws://localhost:3000/ws' ||
              prev === 'localhost:3000/ws' ||
              prev === 'http://localhost:3000/socket.io' ||
              prev === `ws://${initialHostPart}/ws` ||
              prev.startsWith('ws://localhost:3000') ||
              prev.startsWith('http://localhost:3000')
            ) {
              return `${scheme}${hostPart}${formattedPath}`;
            }
            return prev;
          });
        } else {
          setUrlInput((prev) => {
            if (
              !prev ||
              prev === 'ws://localhost:3000/ws' ||
              prev === 'localhost:3000/ws' ||
              prev === 'http://localhost:3000/socket.io' ||
              prev === `ws://${initialHostPart}/ws` ||
              prev.startsWith('ws://localhost:3000') ||
              prev.startsWith('http://localhost:3000')
            ) {
              return `ws://${hostPart}/ws`;
            }
            return prev;
          });
        }
      }
    } catch (err) {
      console.error('Failed to load WS routes:', err);
    }
  };

  // Two-way synchronization between URL input and queryParams table
  const updateUrlFromParams = (paramsList: WsParam[]) => {
    isSyncingParamsRef.current = true;
    setUrlInput((current) => {
      let base = current;
      const qIdx = base.indexOf('?');
      if (qIdx !== -1) {
        base = base.substring(0, qIdx);
      }
      const enabled = paramsList.filter(
        (p) => p.enabled !== false && p.key.trim(),
      );
      if (enabled.length === 0) return base;
      const sp = new URLSearchParams();
      enabled.forEach((p) => {
        sp.append(p.key.trim(), p.value);
      });
      return `${base}?${sp.toString()}`;
    });
    setTimeout(() => {
      isSyncingParamsRef.current = false;
    }, 50);
  };

  const handleUrlInputChange = (val: string) => {
    setUrlInput(val);
    if (/^wss?:\/\//i.test(val)) {
      setProtocol('ws');
    } else if (/^https?:\/\//i.test(val)) {
      setProtocol('socketio');
    }

    const clean = val.replace(/^[a-zA-Z][a-zA-Z0-9+-.]*:\/\//, '');
    const slashIdx = clean.indexOf('/');
    if (slashIdx !== -1) {
      const pathWithQuery = clean.substring(slashIdx);
      const qIndex = pathWithQuery.indexOf('?');
      setSelectedRoutePath(
        qIndex !== -1 ? pathWithQuery.substring(0, qIndex) : pathWithQuery,
      );
      const hostPort = clean.substring(0, slashIdx);
      if (hostPort.trim()) {
        setAppBaseUrl(`http://${hostPort.trim()}`);
      }
    } else {
      setSelectedRoutePath('');
      if (clean.trim()) {
        setAppBaseUrl(`http://${clean.trim()}`);
      }
    }

    if (!isSyncingParamsRef.current) {
      const qIdx = val.indexOf('?');
      if (qIdx !== -1) {
        const searchStr = val.substring(qIdx + 1);
        try {
          const sp = new URLSearchParams(searchStr);
          const parsed: WsParam[] = [];
          sp.forEach((value, key) => {
            parsed.push({ key, value, enabled: true });
          });
          setQueryParams(parsed);
        } catch {}
      } else {
        setQueryParams([]);
      }
    }
  };

  const handleProtocolToggle = (newProto: 'ws' | 'socketio') => {
    setProtocol(newProto);
    setUrlInput((current) => {
      if (newProto === 'ws') {
        if (/^https:\/\//i.test(current))
          return current.replace(/^https:\/\//i, 'wss://');
        if (/^http:\/\//i.test(current))
          return current.replace(/^http:\/\//i, 'ws://');
        if (!/^[a-zA-Z][a-zA-Z0-9+-.]*:\/\//.test(current))
          return `ws://${current}`;
      } else {
        if (/^wss:\/\//i.test(current))
          return current.replace(/^wss:\/\//i, 'https://');
        if (/^ws:\/\//i.test(current))
          return current.replace(/^ws:\/\//i, 'http://');
        if (!/^[a-zA-Z][a-zA-Z0-9+-.]*:\/\//.test(current))
          return `http://${current}`;
      }
      return current;
    });
  };

  const handleRouteSelect = (pathVal: string) => {
    setSelectedRoutePath(pathVal);
    setMobileWsPane('composer');

    // Update urlInput keeping user's configured scheme, host, port, and query params intact
    setUrlInput((current) => {
      let scheme = protocol === 'socketio' ? 'http://' : 'ws://';
      let rest = current;
      if (/^[a-zA-Z][a-zA-Z0-9+-.]*:\/\//.test(current)) {
        const match = current.match(/^([a-zA-Z][a-zA-Z0-9+-.]*:\/\/)/);
        if (match) {
          scheme = match[1];
          rest = current.substring(scheme.length);
        }
      }
      const slashIdx = rest.indexOf('/');
      let hostPart =
        slashIdx !== -1 ? rest.substring(0, slashIdx) : rest.trim();
      const detectedHostPart = appBaseUrl.replace(/^https?:\/\//, '');
      if (
        !hostPart ||
        (hostPart === 'localhost:3000' && detectedHostPart !== 'localhost:3000')
      ) {
        hostPart = detectedHostPart;
      }
      const formattedPath = pathVal.startsWith('/') ? pathVal : '/' + pathVal;

      // Retain existing query params if any
      const existingQIdx = current.indexOf('?');
      const queryString =
        existingQIdx !== -1 ? current.substring(existingQIdx) : '';
      return `${scheme}${hostPart}${formattedPath}${queryString}`;
    });

    const route = wsRoutes.find((r) => r.path === pathVal);
    if (!route) return;

    let normalizedPath = pathVal;
    try {
      if (/^https?:\/\//i.test(pathVal)) {
        normalizedPath = new URL(pathVal).pathname;
      }
    } catch {
      normalizedPath = pathVal;
    }
    const lowerPath = normalizedPath.toLowerCase();
    const isSocketIoPath =
      lowerPath.startsWith('/socket.io') ||
      lowerPath.includes('/socket.io/') ||
      lowerPath === '/socket.io';
    const isSocketPath =
      lowerPath === '/socket' ||
      lowerPath.startsWith('/socket/') ||
      lowerPath.includes('/socket/');
    const autoProtocol =
      isSocketIoPath || isSocketPath || (route as any).protocol === 'socketio'
        ? 'socketio'
        : 'ws';
    setProtocol(autoProtocol);

    // Pre-fill payload placeholder
    if (route.schema && route.schema.message) {
      setPayloadType('json');
      setMessagePayload(JSON.stringify(route.schema.message, null, 2));
    } else {
      setPayloadType('json');
      setMessagePayload('{\n  "event": "message",\n  "data": {}\n}');
    }
  };

  const appendWsLog = (
    type: 'sent' | 'received' | 'info' | 'error',
    content: string,
  ) => {
    const timeStr = new Date().toLocaleTimeString();

    if (type === 'sent') setFramesSentCount((c) => c + 1);
    if (type === 'received') setFramesRecvCount((c) => c + 1);

    // If recording is active, capture sent/received frames
    if (recording && (type === 'sent' || type === 'received')) {
      const delay = Date.now() - recordStartTimeRef.current;
      let ev: string | null = null;
      let pay: any = null;

      if (content.startsWith('Event: ')) {
        const parts = content.split(' | Payload: ');
        ev = parts[0].substring(7);
        try {
          pay = JSON.parse(parts[1]);
        } catch {
          pay = parts[1];
        }
      }

      setRecordedMessages((prev) => [
        ...prev,
        {
          type,
          delay,
          content,
          event: ev,
          payload: pay,
        },
      ]);
    }

    setLogs((prev) => {
      const next: WsLogItem[] = [
        ...prev,
        {
          type,
          time: timeStr,
          payload: content,
        },
      ];
      if (next.length > settings.maxLogFrames) {
        return next.slice(-settings.maxLogFrames);
      }
      return next;
    });
  };

  const disconnectWs = () => {
    manualDisconnectRef.current = true;
    if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    if (heartbeatIntervalRef.current)
      clearInterval(heartbeatIntervalRef.current);

    if (clientRef.current) {
      if (typeof clientRef.current.close === 'function') {
        clientRef.current.close();
      } else if (typeof clientRef.current.disconnect === 'function') {
        clientRef.current.disconnect();
      }
      clientRef.current = null;
    }
    setActiveSocketId(null);
    setConnStatus('disconnected');
  };

  const connectWs = () => {
    if (!urlInput.trim()) {
      alert('Please enter a connection URL or port');
      return;
    }

    disconnectWs();
    manualDisconnectRef.current = false;
    setConnStatus('connecting');

    // 1. Resolve Environment Variables
    const rawResolvedUrl = substituteRequestVariables(
      urlInput.trim(),
      availableVariablesRef.current,
    );

    // 2. Build Effective Headers
    const activeHeaders: Record<string, string> = {};
    headers
      .filter((h) => h.enabled !== false && h.key.trim())
      .forEach((h) => {
        const trimmedKey = h.key.trim();
        const val = substituteRequestVariables(
          h.value,
          availableVariablesRef.current,
        );
        activeHeaders[trimmedKey] = val;
        activeHeaders[trimmedKey.toLowerCase()] = val;
      });

    // 3. Process Authentication
    let resolvedToken = '';
    if (authType === 'bearer' && bearerToken.trim()) {
      resolvedToken = substituteRequestVariables(
        bearerToken.trim(),
        availableVariablesRef.current,
      );
      activeHeaders['Authorization'] = 'Bearer ' + resolvedToken;
      activeHeaders['authorization'] = 'Bearer ' + resolvedToken;
    } else if (authType === 'basic') {
      const u = substituteRequestVariables(
        basicUser.trim(),
        availableVariablesRef.current,
      );
      const p = substituteRequestVariables(
        basicPass.trim(),
        availableVariablesRef.current,
      );
      const b64 =
        typeof btoa !== 'undefined'
          ? btoa(`${u}:${p}`)
          : Buffer.from(`${u}:${p}`).toString('base64');
      activeHeaders['Authorization'] = 'Basic ' + b64;
      activeHeaders['authorization'] = 'Basic ' + b64;
    } else if (authType === 'apikey' && apiKeyName.trim()) {
      const k = substituteRequestVariables(
        apiKeyName.trim(),
        availableVariablesRef.current,
      );
      const v = substituteRequestVariables(
        apiKeyValue.trim(),
        availableVariablesRef.current,
      );
      if (apiKeyLocation === 'header') {
        activeHeaders[k] = v;
        activeHeaders[k.toLowerCase()] = v;
      }
    }

    // If Authorization header is configured directly in Headers tab, extract resolvedToken
    if (!resolvedToken) {
      const authHeaderVal =
        activeHeaders['Authorization'] || activeHeaders['authorization'];
      if (authHeaderVal) {
        const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(authHeaderVal);
        if (match) {
          resolvedToken = match[1];
        }
      }
    }

    // 4. Parse Base URL, Scheme, Host, Path and Query
    let inputClean = rawResolvedUrl;
    let isSecure = false;
    let explicitProtocol: 'ws' | 'socketio' = protocol;

    if (/^wss:\/\//i.test(inputClean)) {
      isSecure = true;
      explicitProtocol = 'ws';
      inputClean = inputClean.substring(6);
    } else if (/^ws:\/\//i.test(inputClean)) {
      isSecure = false;
      explicitProtocol = 'ws';
      inputClean = inputClean.substring(5);
    } else if (/^https:\/\//i.test(inputClean)) {
      isSecure = true;
      explicitProtocol = 'socketio';
      inputClean = inputClean.substring(8);
    } else if (/^http:\/\//i.test(inputClean)) {
      isSecure = false;
      explicitProtocol = 'socketio';
      inputClean = inputClean.substring(7);
    } else if (
      typeof window !== 'undefined' &&
      window.location.protocol === 'https:'
    ) {
      isSecure = true;
    }

    const slashIdx = inputClean.indexOf('/');
    const host =
      slashIdx !== -1 ? inputClean.substring(0, slashIdx) : inputClean;
    const pathAndQuery = slashIdx !== -1 ? inputClean.substring(slashIdx) : '/';

    const qIdx = pathAndQuery.indexOf('?');
    const rawPath =
      qIdx !== -1 ? pathAndQuery.substring(0, qIdx) : pathAndQuery;
    const queryString = qIdx !== -1 ? pathAndQuery.substring(qIdx + 1) : '';

    const sp = new URLSearchParams(queryString);

    // Apply enabled queryParams from table if not already present
    queryParams
      .filter((p) => p.enabled !== false && p.key.trim())
      .forEach((p) => {
        const k = substituteRequestVariables(
          p.key.trim(),
          availableVariablesRef.current,
        );
        const v = substituteRequestVariables(
          p.value,
          availableVariablesRef.current,
        );
        sp.set(k, v);
      });

    // If API Key is configured in Query
    if (
      authType === 'apikey' &&
      apiKeyLocation === 'query' &&
      apiKeyName.trim()
    ) {
      const k = substituteRequestVariables(
        apiKeyName.trim(),
        availableVariablesRef.current,
      );
      const v = substituteRequestVariables(
        apiKeyValue.trim(),
        availableVariablesRef.current,
      );
      sp.set(k, v);
    }

    // If forwardHeadersToQueryParams is enabled, inject auth and custom headers as query parameters
    if (settings.forwardHeadersToQueryParams) {
      if (resolvedToken && !sp.has('token')) {
        sp.set('token', resolvedToken);
      }
      Object.entries(activeHeaders).forEach(([headerKey, headerVal]) => {
        const lk = headerKey.toLowerCase();
        if (
          lk !== 'sec-websocket-protocol' &&
          lk !== 'host' &&
          lk !== 'connection' &&
          lk !== 'upgrade'
        ) {
          if (!sp.has(lk)) {
            sp.set(lk, headerVal);
          }
          if (!sp.has(headerKey)) {
            sp.set(headerKey, headerVal);
          }
        }
      });
    }

    const finalQuery = sp.toString();
    const fullPath = `${rawPath}${finalQuery ? `?${finalQuery}` : ''}`;

    appendWsLog(
      'info',
      `Connecting to ${host}${rawPath} using ${explicitProtocol === 'socketio' ? 'Socket.IO' : 'Raw WebSocket'} (Headers: ${Object.keys(activeHeaders).length}, Params: ${sp.size})...`,
    );

    // 5. Arm Connection Timeout Guard
    if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
    connTimeoutRef.current = setTimeout(() => {
      if (connStatusRef.current === 'connecting') {
        appendWsLog(
          'error',
          `Connection timed out after ${settings.connectionTimeout}s. Verify server host and port.`,
        );
        disconnectWs();
        setConnStatus('error');
      }
    }, settings.connectionTimeout * 1000);

    try {
      if (explicitProtocol === 'socketio') {
        const httpProto = isSecure ? 'https://' : 'http://';
        const serverOrigin = `${httpProto}${host}`;

        let enginePath = settings.socketIoPath.trim() || '/socket.io';
        let namespace = '/';

        const normPath = rawPath.replace(/\/+$/, '') || '/';
        if (normPath === '/' || normPath === '/socket.io') {
          enginePath = '/socket.io';
          namespace = '/';
        } else if (normPath.endsWith('/socket.io')) {
          enginePath = normPath;
          namespace = '/';
        } else {
          const matchingRoute = wsRoutes.find((r) => r.path === normPath);
          if (matchingRoute && isSocketIoRoutePath(matchingRoute.path)) {
            enginePath = normPath;
            namespace = '/';
          } else {
            namespace = normPath;
            enginePath = settings.socketIoPath.trim() || '/socket.io';
          }
        }

        const connectTarget = `${serverOrigin}${namespace === '/' ? '' : namespace}`;

        // Build Socket.IO auth object: publish all active headers into auth so they are available
        // via socket.handshake.auth across all transports (including direct WebSocket)
        const socketIoAuth: Record<string, any> = {};

        Object.entries(activeHeaders).forEach(([headerKey, headerVal]) => {
          socketIoAuth[headerKey] = headerVal;
          socketIoAuth[headerKey.toLowerCase()] = headerVal;
          const lk = headerKey.toLowerCase();
          if (lk === 'authorization') {
            const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(headerVal);
            if (match) {
              socketIoAuth.token = match[1];
            }
          }
          if (lk === 'x-api-key' || lk === 'apikey') {
            socketIoAuth.apiKey = headerVal;
            socketIoAuth.apikey = headerVal;
          }
        });

        if (resolvedToken) {
          socketIoAuth.token = resolvedToken;
          socketIoAuth.authorization = 'Bearer ' + resolvedToken;
          socketIoAuth.Authorization = 'Bearer ' + resolvedToken;
        }
        if (authType === 'basic') {
          socketIoAuth.user = substituteRequestVariables(
            basicUser.trim(),
            availableVariablesRef.current,
          );
          socketIoAuth.password = substituteRequestVariables(
            basicPass.trim(),
            availableVariablesRef.current,
          );
        } else if (authType === 'apikey' && apiKeyName.trim()) {
          const k = apiKeyName.trim();
          const v = substituteRequestVariables(
            apiKeyValue.trim(),
            availableVariablesRef.current,
          );
          socketIoAuth[k] = v;
          socketIoAuth[k.toLowerCase()] = v;
        }

        // In Socket.IO, polling must precede websocket by default so the HTTP handshake transmits
        // extraHeaders (socket.handshake.headers) into the server before WebSocket upgrade!
        const transportsList =
          settings.socketIoTransports === 'websocket'
            ? ['websocket']
            : settings.socketIoTransports === 'polling'
              ? ['polling']
              : ['polling', 'websocket'];

        const socket = io(connectTarget, {
          path: enginePath,
          transports: transportsList,
          extraHeaders: activeHeaders,
          auth: Object.keys(socketIoAuth).length > 0 ? socketIoAuth : undefined,
          query: Object.fromEntries(sp.entries()),
          forceNew: true,
          reconnection: settings.autoReconnect,
          reconnectionAttempts: settings.maxReconnectAttempts,
          reconnectionDelay: settings.reconnectInterval,
          timeout: settings.connectionTimeout * 1000,
        });

        clientRef.current = socket;

        socket.on('connect', () => {
          if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
          reconnectAttemptsRef.current = 0;
          setConnStatus('connected');
          setActiveSocketId(socket.id || null);
          appendWsLog(
            'info',
            `Socket.IO Connected (ID: ${socket.id}, Transport: ${socket.io?.engine?.transport?.name || 'websocket'})`,
          );

          // Start Heartbeat if enabled
          if (settings.heartbeatEnabled && settings.heartbeatInterval > 0) {
            if (heartbeatIntervalRef.current)
              clearInterval(heartbeatIntervalRef.current);
            heartbeatIntervalRef.current = setInterval(() => {
              if (clientRef.current && clientRef.current.connected) {
                const payload = substituteRequestVariables(
                  settings.heartbeatPayload,
                  availableVariablesRef.current,
                );
                clientRef.current.emit('ping', payload);
                if (!settings.hideHeartbeatFrames) {
                  appendWsLog(
                    'sent',
                    `[HEARTBEAT] Event: ping | Payload: ${payload}`,
                  );
                }
              }
            }, settings.heartbeatInterval * 1000);
          }
        });

        socket.on('connect_error', (err: any) => {
          if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
          setConnStatus('error');
          appendWsLog(
            'error',
            `Connection error: ${err?.message || String(err)}`,
          );
        });

        socket.on('disconnect', (reason) => {
          if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
          if (heartbeatIntervalRef.current)
            clearInterval(heartbeatIntervalRef.current);
          setActiveSocketId(null);
          setConnStatus('disconnected');
          appendWsLog('info', `Socket.IO Disconnected. Reason: ${reason}`);
        });

        socket.onAny((event, ...args) => {
          const contentStr = `Event: ${event} | Payload: ${JSON.stringify(args)}`;
          appendWsLog('received', contentStr);
          checkWsAssertions(event, JSON.stringify(args));
        });
      } else {
        // Raw WebSocket connection
        const wsProto = isSecure ? 'wss://' : 'ws://';
        let wsUrl = `${wsProto}${host}${fullPath}`;

        // Extract subprotocols
        const subprotocolSet = new Set<string>();
        if (settings.subprotocols.trim()) {
          settings.subprotocols
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .forEach((p) => subprotocolSet.add(p));
        }
        if (activeHeaders['Sec-WebSocket-Protocol']) {
          activeHeaders['Sec-WebSocket-Protocol']
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .forEach((p) => subprotocolSet.add(p));
        }
        const protocolsList =
          subprotocolSet.size > 0 ? Array.from(subprotocolSet) : undefined;

        // Route through Studio WebSocket Proxy to publish real HTTP handshake headers
        if (settings.useStudioProxy && typeof window !== 'undefined') {
          const currentProto =
            window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          const proxyTarget = `${wsProto}${host}${fullPath}`;
          const encodedTarget = encodeURIComponent(proxyTarget);
          const encodedHeaders = encodeURIComponent(
            JSON.stringify(activeHeaders),
          );
          wsUrl = `${currentProto}//${window.location.host}/__studio/api/ws/proxy?target=${encodedTarget}&headers=${encodedHeaders}&token=${encodeURIComponent(getToken())}`;
        }

        const socket = protocolsList
          ? new WebSocket(wsUrl, protocolsList)
          : new WebSocket(wsUrl);
        clientRef.current = socket;

        socket.onopen = () => {
          if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
          reconnectAttemptsRef.current = 0;
          setConnStatus('connected');
          appendWsLog(
            'info',
            `WebSocket Connection Established (${protocolsList ? 'Subprotocols: ' + protocolsList.join(', ') : 'Default'})`,
          );

          // Start Heartbeat if enabled
          if (settings.heartbeatEnabled && settings.heartbeatInterval > 0) {
            if (heartbeatIntervalRef.current)
              clearInterval(heartbeatIntervalRef.current);
            heartbeatIntervalRef.current = setInterval(() => {
              if (
                clientRef.current &&
                clientRef.current.readyState === WebSocket.OPEN
              ) {
                const payload = substituteRequestVariables(
                  settings.heartbeatPayload,
                  availableVariablesRef.current,
                );
                clientRef.current.send(payload);
                if (!settings.hideHeartbeatFrames) {
                  appendWsLog('sent', `[HEARTBEAT] ${payload}`);
                }
              }
            }, settings.heartbeatInterval * 1000);
          }
        };

        socket.onerror = () => {
          if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
          setConnStatus('error');
          appendWsLog('error', 'WebSocket error event received');
        };

        socket.onclose = (e) => {
          if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
          if (heartbeatIntervalRef.current)
            clearInterval(heartbeatIntervalRef.current);
          setConnStatus('disconnected');
          appendWsLog(
            'info',
            `WebSocket Closed (Code: ${e.code}, Reason: ${e.reason || 'none'})`,
          );

          // Handle Auto-Reconnect for Raw WebSocket
          if (settings.autoReconnect && !manualDisconnectRef.current) {
            if (reconnectAttemptsRef.current < settings.maxReconnectAttempts) {
              reconnectAttemptsRef.current += 1;
              const delay = settings.reconnectInterval;
              appendWsLog(
                'info',
                `[AUTO-RECONNECT] Attempt ${reconnectAttemptsRef.current}/${settings.maxReconnectAttempts} in ${delay}ms...`,
              );
              reconnectTimerRef.current = setTimeout(() => {
                connectWs();
              }, delay);
            } else {
              appendWsLog(
                'error',
                `[AUTO-RECONNECT] Reconnection limit reached (${settings.maxReconnectAttempts} attempts).`,
              );
            }
          }
        };

        socket.onmessage = (e) => {
          appendWsLog('received', String(e.data));
          let eventNameMatch: string | null = null;
          try {
            const parsed = JSON.parse(e.data);
            eventNameMatch =
              parsed.event || parsed.type || parsed.action || null;
          } catch {}
          checkWsAssertions(eventNameMatch, String(e.data));
        };
      }
    } catch (err: any) {
      if (connTimeoutRef.current) clearTimeout(connTimeoutRef.current);
      setConnStatus('error');
      appendWsLog('error', `Failed to connect: ${err?.message || String(err)}`);
    }
  };

  const handleSendMessage = () => {
    if (!clientRef.current) return;
    const isConnected =
      protocol === 'socketio'
        ? clientRef.current.connected
        : clientRef.current.readyState === WebSocket.OPEN;

    if (!isConnected) {
      alert('WebSocket is not connected');
      return;
    }

    // Resolve any {{variable}} inside payload
    const resolvedPayload = substituteRequestVariables(
      messagePayload.trim(),
      availableVariablesRef.current,
    );

    let payloadObj: any;
    if (payloadType === 'none') {
      payloadObj = undefined;
    } else if (payloadType === 'json') {
      if (resolvedPayload) {
        try {
          payloadObj = JSON.parse(resolvedPayload);
        } catch (err: any) {
          alert('Invalid JSON payload: ' + err.message);
          return;
        }
      } else {
        payloadObj = {};
      }
    } else if (payloadType === 'binary') {
      try {
        const cleanBase64 = resolvedPayload.replace(/\s+/g, '');
        const binaryStr = atob(cleanBase64);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        payloadObj = bytes.buffer;
      } catch (err: any) {
        alert('Invalid Base64 binary payload: ' + err.message);
        return;
      }
    } else {
      // text, xml, yaml
      payloadObj = resolvedPayload;
    }

    if (protocol === 'socketio') {
      const resolvedEvent = substituteRequestVariables(
        eventName.trim(),
        availableVariablesRef.current,
      );
      if (payloadType === 'none' || payloadObj === undefined) {
        clientRef.current.emit(resolvedEvent);
        appendWsLog('sent', `Event: ${resolvedEvent} (no payload)`);
      } else {
        clientRef.current.emit(resolvedEvent, payloadObj);
        const logContent =
          payloadType === 'binary'
            ? `Event: ${resolvedEvent} | Binary [${(payloadObj as ArrayBuffer).byteLength} bytes]`
            : `Event: ${resolvedEvent} | Payload: ${typeof payloadObj === 'object' ? JSON.stringify(payloadObj) : String(payloadObj)}`;
        appendWsLog('sent', logContent);
      }
    } else {
      if (payloadType === 'none' || payloadObj === undefined) {
        clientRef.current.send('');
        appendWsLog('sent', '(empty frame)');
      } else if (payloadType === 'binary') {
        clientRef.current.send(payloadObj);
        appendWsLog(
          'sent',
          `Binary [${(payloadObj as ArrayBuffer).byteLength} bytes]`,
        );
      } else {
        const msgStr =
          typeof payloadObj === 'object'
            ? JSON.stringify(payloadObj)
            : String(payloadObj);
        clientRef.current.send(msgStr);
        appendWsLog('sent', msgStr);
      }
    }
  };

  const handleJoinRoom = () => {
    if (!roomName.trim() || !clientRef.current || protocol !== 'socketio')
      return;
    clientRef.current.emit('join', roomName.trim());
    appendWsLog('sent', `Emitted "join" to room: ${roomName.trim()}`);
  };

  const handleLeaveRoom = () => {
    if (!roomName.trim() || !clientRef.current || protocol !== 'socketio')
      return;
    clientRef.current.emit('leave', roomName.trim());
    appendWsLog('sent', `Emitted "leave" to room: ${roomName.trim()}`);
  };

  // Recording
  const toggleRecording = () => {
    if (!recording) {
      setRecording(true);
      setRecordedMessages([]);
      recordStartTimeRef.current = Date.now();
      appendWsLog(
        'info',
        '[RECORD] Recording session started. Outbound and inbound messages will be captured.',
      );
    } else {
      setRecording(false);
      appendWsLog(
        'info',
        `[RECORD] Recording stopped. ${recordedMessages.length} messages saved.`,
      );
    }
  };

  const handleReplaySession = async () => {
    if (recordedMessages.length === 0) return;

    appendWsLog('info', '[REPLAY] Starting auto-replay of recorded session...');
    appendWsLog('info', '[REPLAY] Reconnecting WebSocket...');
    disconnectWs();
    connectWs();

    let retries = 50;
    let connected = false;
    while (retries > 0) {
      if (clientRef.current) {
        const open =
          protocol === 'socketio'
            ? clientRef.current.connected
            : clientRef.current.readyState === WebSocket.OPEN;
        if (open) {
          connected = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
      retries--;
    }

    if (!connected || !clientRef.current) {
      appendWsLog('error', '[REPLAY] Failed to connect for replay.');
      return;
    }

    appendWsLog(
      'info',
      '[REPLAY] WebSocket connected. Sending outbound events with delays...',
    );

    const outbounds = recordedMessages.filter((m) => m.type === 'sent');
    for (const msg of outbounds) {
      await new Promise((r) => setTimeout(r, msg.delay));
      appendWsLog(
        'info',
        `[REPLAY] Replaying outbound message after ${msg.delay}ms`,
      );

      if (protocol === 'socketio') {
        if (msg.event) {
          clientRef.current.emit(msg.event, msg.payload);
          appendWsLog(
            'sent',
            `Event: ${msg.event} | Payload: ${JSON.stringify(msg.payload)}`,
          );
        } else {
          clientRef.current.send(msg.content);
          appendWsLog('sent', msg.content);
        }
      } else {
        clientRef.current.send(msg.content);
        appendWsLog('sent', msg.content);
      }
    }

    appendWsLog('info', '[REPLAY] Completed sending all outbound messages.');
  };

  // Assertions
  const addAssertionRule = () => {
    const newRule: AssertionRule = {
      id: 'rule-' + Date.now(),
      type: 'contains',
      target: 'event',
      value: '',
    };
    setRules((prev) => [...prev, newRule]);
  };

  const removeAssertionRule = (id: string) => {
    setRules((prev) => prev.filter((r) => r.id !== id));
  };

  const updateAssertionRule = (
    id: string,
    field: keyof AssertionRule,
    value: string,
  ) => {
    setRules((prev) =>
      prev.map((r) => (r.id === id ? { ...r, [field]: value } : r)),
    );
  };

  const partialDeepMatch = (actual: any, expected: any): boolean => {
    if (actual === expected) return true;
    if (typeof expected !== 'object' || expected === null) return false;
    if (typeof actual !== 'object' || actual === null) return false;

    for (const key of Object.keys(expected)) {
      if (!(key in actual)) return false;
      if (!partialDeepMatch(actual[key], expected[key])) return false;
    }
    return true;
  };

  const checkWsAssertions = (
    eventNameMatch: string | null,
    messageContent: string,
  ) => {
    if (rules.length === 0) return;

    appendWsLog('info', '[ASSERTION] Checking assertions for message...');

    let parsedPayload: any = null;
    try {
      parsedPayload = JSON.parse(messageContent);
    } catch {}

    rules.forEach((rule) => {
      if (!rule.value.trim()) return;

      let matched = false;
      const targetVal =
        rule.target === 'event'
          ? eventNameMatch || messageContent
          : messageContent;

      if (rule.type === 'equals') {
        matched = targetVal === rule.value;
      } else if (rule.type === 'contains') {
        matched = targetVal.includes(rule.value);
      } else if (rule.type === 'regex') {
        try {
          const reg = new RegExp(rule.value);
          matched = reg.test(targetVal);
        } catch {}
      }

      if (
        rule.target === 'payload' &&
        parsedPayload &&
        rule.type === 'contains'
      ) {
        try {
          const expected = JSON.parse(rule.value);
          matched = partialDeepMatch(parsedPayload, expected);
        } catch {
          matched = messageContent.includes(rule.value);
        }
      }

      if (matched) {
        appendWsLog(
          'info',
          `[ASSERTION PASSED] Matches rule: Target: ${rule.target} | Match: ${rule.type} | Value: "${rule.value}"`,
        );
      } else {
        appendWsLog(
          'error',
          `[ASSERTION FAILED] Target: ${rule.target} | Expected Match: "${rule.value}" | Actual: ${targetVal}`,
        );
      }
    });
  };

  const clearLogs = () => {
    setLogs([]);
    setFramesSentCount(0);
    setFramesRecvCount(0);
  };

  const activeHeadersCount = headers.filter(
    (h) => h.enabled !== false && h.key,
  ).length;
  const activeParamsCount = queryParams.filter(
    (p) => p.enabled !== false && p.key,
  ).length;

  return (
    <div
      className={`ws-tester-layout ${sidebarCollapsed ? 'sidebar-collapsed' : ''} ${trafficCollapsed ? 'traffic-collapsed' : ''} mobile-pane-${mobileWsPane}`}
    >
      {/* Mobile Top Segmented Switcher (Routes | Composer | Traffic) */}
      <div className="mobile-ws-nav">
        <button
          type="button"
          className={`mobile-ws-nav-btn ${mobileWsPane === 'routes' ? 'active' : ''}`}
          onClick={() => setMobileWsPane('routes')}
        >
          <Radio size={13} />
          <span>Routes</span>
          <span className="mobile-tester-badge">{wsRoutes.length}</span>
        </button>
        <button
          type="button"
          className={`mobile-ws-nav-btn ${mobileWsPane === 'composer' ? 'active' : ''}`}
          onClick={() => setMobileWsPane('composer')}
        >
          <Zap size={13} />
          <span>Composer</span>
          <span
            className="status-dot"
            style={{
              background:
                connStatus === 'connected'
                  ? 'var(--success)'
                  : connStatus === 'connecting'
                    ? 'var(--warning)'
                    : 'var(--text-muted)',
            }}
          />
        </button>
        <button
          type="button"
          className={`mobile-ws-nav-btn ${mobileWsPane === 'traffic' ? 'active' : ''}`}
          onClick={() => setMobileWsPane('traffic')}
        >
          <Activity size={13} />
          <span>Traffic</span>
          <span className="mobile-tester-badge">{logs.length}</span>
        </button>
      </div>

      {/* Collapsed Rail for WS Routes */}
      {sidebarCollapsed && (
        <div
          role="button"
          tabIndex={0}
          className="collapsed-section-rail left"
          style={{ gridArea: 'routes', gridColumn: 1 }}
          onClick={() => setSidebarCollapsed(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') setSidebarCollapsed(false);
          }}
          title="Click to expand WS Routes sidebar"
        >
          <PanelLeftOpen size={14} />
          <span className="rail-label">Routes ({wsRoutes.length})</span>
        </div>
      )}

      {/* ── Pane 1: Left WS Route Directory & Sidebar ───────────────── */}
      {(!sidebarCollapsed || mobileWsPane === 'routes') && (
        <aside
          className="ws-sidebar"
          style={{ gridArea: 'routes', gridColumn: 1 }}
        >
          <div
            style={{
              padding: '10px 14px',
              borderBottom: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              background: 'var(--bg-primary)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <div
                style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
              >
                <Radio size={14} style={{ color: 'var(--accent)' }} />
                <span
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.06em',
                    color: 'var(--text-secondary)',
                  }}
                >
                  WS Routes ({wsRoutes.length})
                </span>
              </div>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ padding: '3px 5px', color: 'var(--text-muted)' }}
                onClick={() => setSidebarCollapsed(true)}
                title="Collapse WS Routes sidebar"
              >
                <PanelLeftClose size={13} />
              </button>
            </div>

            {wsRoutes.length > 0 && (
              <div style={{ position: 'relative' }}>
                <Search
                  size={12}
                  style={{
                    position: 'absolute',
                    left: '8px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--text-muted)',
                  }}
                />
                <input
                  type="text"
                  className="filter-search-input"
                  placeholder="Filter routes..."
                  style={{
                    paddingLeft: '26px',
                    fontSize: '11px',
                    height: '28px',
                  }}
                  value={searchWsQuery}
                  onChange={(e) => setSearchWsQuery(e.target.value)}
                />
              </div>
            )}
          </div>

          <div
            style={{
              flex: 1,
              overflowY: 'auto',
              padding: '8px',
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
            }}
          >
            {wsRoutes.length === 0 ? (
              <div
                style={{
                  padding: '24px 12px',
                  textAlign: 'center',
                  color: 'var(--text-muted)',
                  fontSize: '11px',
                  fontStyle: 'italic',
                }}
              >
                No WebSocket routes detected. Connect to custom URL or define a
                WS handler.
              </div>
            ) : (
              wsRoutes
                .filter(
                  (r) =>
                    !searchWsQuery ||
                    r.path.toLowerCase().includes(searchWsQuery.toLowerCase()),
                )
                .map((r) => {
                  const isActive = selectedRoutePath === r.path;
                  return (
                    <button
                      key={r.path}
                      className={`ws-route-card ${isActive ? 'active' : ''}`}
                      onClick={() => handleRouteSelect(r.path)}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          minWidth: 0,
                          overflow: 'hidden',
                        }}
                      >
                        <span
                          className="method-badge method-WS"
                          style={{ fontSize: '9px', padding: '1px 5px' }}
                        >
                          WS
                        </span>
                        <span
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: '11.5px',
                            textOverflow: 'ellipsis',
                            overflow: 'hidden',
                            whiteSpace: 'nowrap',
                          }}
                          title={r.path}
                        >
                          {r.path}
                        </span>
                      </div>
                      {isActive && (
                        <ChevronRight
                          size={13}
                          style={{ color: 'var(--accent)', flexShrink: 0 }}
                        />
                      )}
                    </button>
                  );
                })
            )}

            {/* Custom Route Input if user wants manual path */}
            <div
              style={{
                marginTop: '8px',
                paddingTop: '8px',
                borderTop: '1px solid var(--border)',
              }}
            >
              <label
                className="form-label"
                style={{
                  fontSize: '10px',
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                }}
              >
                Custom Path
              </label>
              <input
                type="text"
                className="text-input"
                style={{
                  fontSize: '11px',
                  padding: '5px 8px',
                  fontFamily: 'var(--font-mono)',
                }}
                placeholder="/ws/custom"
                value={selectedRoutePath}
                onChange={(e) => handleRouteSelect(e.target.value)}
              />
            </div>

            {/* Socket.IO Rooms (Conditional) */}
            {protocol === 'socketio' && (
              <div
                style={{
                  marginTop: '10px',
                  paddingTop: '10px',
                  borderTop: '1px solid var(--border)',
                }}
              >
                <div
                  style={{
                    fontSize: '10px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    color: 'var(--text-secondary)',
                    marginBottom: '6px',
                  }}
                >
                  Socket.IO Rooms
                </div>
                <input
                  className="text-input"
                  type="text"
                  placeholder="Room identifier"
                  style={{
                    fontSize: '11px',
                    padding: '5px 8px',
                    marginBottom: '6px',
                  }}
                  value={roomName}
                  onChange={(e) => setRoomName(e.target.value)}
                />
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    className="btn btn-secondary"
                    style={{
                      flex: 1,
                      padding: '4px 6px',
                      fontSize: '10px',
                      margin: 0,
                    }}
                    onClick={handleJoinRoom}
                    disabled={connStatus !== 'connected'}
                  >
                    Join
                  </button>
                  <button
                    className="btn btn-secondary"
                    style={{
                      flex: 1,
                      padding: '4px 6px',
                      fontSize: '10px',
                      margin: 0,
                    }}
                    onClick={handleLeaveRoom}
                    disabled={connStatus !== 'connected'}
                  >
                    Leave
                  </button>
                </div>
              </div>
            )}

            {/* Assertion Rules Box */}
            <div
              style={{
                marginTop: '10px',
                paddingTop: '10px',
                borderTop: '1px solid var(--border)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '6px',
                }}
              >
                <span
                  style={{
                    fontSize: '10px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    color: 'var(--text-secondary)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  <CheckSquare size={12} /> Assertions ({rules.length})
                </span>
                <button
                  className="btn btn-secondary"
                  style={{ padding: '2px 6px', fontSize: '10px', margin: 0 }}
                  onClick={addAssertionRule}
                >
                  + Add
                </button>
              </div>
              {rules.length === 0 ? (
                <div
                  style={{
                    fontSize: '11px',
                    color: 'var(--text-muted)',
                    fontStyle: 'italic',
                    padding: '4px 0',
                  }}
                >
                  No active assertions.
                </div>
              ) : (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                  }}
                >
                  {rules.map((rule, idx) => (
                    <div
                      key={rule.id}
                      style={{
                        background: 'var(--bg-primary)',
                        border: '1px solid var(--border)',
                        borderRadius: 'var(--radius-sm)',
                        padding: '6px 8px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                        fontSize: '11px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <span
                          style={{
                            fontWeight: 600,
                            color: 'var(--text-secondary)',
                            fontSize: '10px',
                          }}
                        >
                          #{idx + 1}
                        </span>
                        <button
                          onClick={() => removeAssertionRule(rule.id)}
                          style={{
                            border: 'none',
                            background: 'none',
                            color: 'var(--error)',
                            cursor: 'pointer',
                            padding: '0 2px',
                          }}
                        >
                          ✕
                        </button>
                      </div>
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <select
                          className="select-input"
                          style={{
                            fontSize: '10px',
                            padding: '2px 4px',
                            height: '24px',
                            flex: 1,
                          }}
                          value={rule.target}
                          onChange={(e) =>
                            updateAssertionRule(
                              rule.id,
                              'target',
                              e.target.value,
                            )
                          }
                        >
                          <option value="event">Event</option>
                          <option value="payload">Payload</option>
                        </select>
                        <select
                          className="select-input"
                          style={{
                            fontSize: '10px',
                            padding: '2px 4px',
                            height: '24px',
                            flex: 1,
                          }}
                          value={rule.type}
                          onChange={(e) =>
                            updateAssertionRule(rule.id, 'type', e.target.value)
                          }
                        >
                          <option value="contains">contains</option>
                          <option value="equals">equals</option>
                          <option value="regex">regex</option>
                        </select>
                      </div>
                      <input
                        className="text-input"
                        type="text"
                        placeholder="Expected string"
                        style={{
                          fontSize: '10px',
                          padding: '3px 6px',
                          height: '24px',
                        }}
                        value={rule.value}
                        onChange={(e) =>
                          updateAssertionRule(rule.id, 'value', e.target.value)
                        }
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Traffic Recording */}
            <div
              style={{
                marginTop: 'auto',
                paddingTop: '10px',
                borderTop: '1px solid var(--border)',
              }}
            >
              <div
                style={{
                  fontSize: '10px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  color: 'var(--text-secondary)',
                  marginBottom: '6px',
                }}
              >
                Traffic Recording
              </div>
              <div
                style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
              >
                <button
                  className="btn"
                  style={{
                    background: recording
                      ? 'rgba(239, 68, 68, 0.15)'
                      : 'rgba(239, 68, 68, 0.05)',
                    color: 'var(--error)',
                    borderColor: recording
                      ? 'var(--error)'
                      : 'rgba(239, 68, 68, 0.25)',
                    padding: '6px 10px',
                    fontSize: '11px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    margin: 0,
                  }}
                  onClick={toggleRecording}
                >
                  {recording ? (
                    <>
                      <Square size={12} /> Stop ({recordedMessages.length})
                    </>
                  ) : (
                    <>
                      <CircleDot size={12} /> Record Frames
                    </>
                  )}
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={handleReplaySession}
                  disabled={recordedMessages.length === 0 || recording}
                  style={{
                    padding: '6px 10px',
                    fontSize: '11px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    margin: 0,
                  }}
                >
                  <Play size={12} /> Replay ({recordedMessages.length})
                </button>
              </div>
            </div>
          </div>
        </aside>
      )}

      {/* ── Pane 2: Center Omnibar & Tabbed Configuration ───────────── */}
      <main
        className="ws-main-composer"
        style={{ gridArea: 'composer', gridColumn: 2, minWidth: 0 }}
      >
        {/* Omnibar Header */}
        <div
          style={{
            padding: '12px 16px',
            borderBottom: '1px solid var(--border)',
            background: 'var(--bg-secondary)',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          {/* Expand Routes button if collapsed */}
          {sidebarCollapsed && (
            <button
              type="button"
              className="btn btn-ghost"
              style={{
                borderRight: '1px solid var(--border)',
                padding: '0 10px',
                height: '32px',
                color: 'var(--text-secondary)',
                fontSize: '11px',
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
              }}
              onClick={() => setSidebarCollapsed(false)}
              title="Expand WS Routes sidebar"
            >
              <PanelLeftOpen size={13} style={{ color: 'var(--accent)' }} />
              <span style={{ fontWeight: 500 }}>Routes</span>
            </button>
          )}

          {/* Protocol segmented toggle */}
          <div
            style={{
              display: 'flex',
              background: 'var(--bg-primary)',
              padding: '2px',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border)',
            }}
          >
            <button
              type="button"
              className={`pill-btn ${protocol === 'ws' ? 'active' : ''}`}
              style={{
                fontSize: '11px',
                padding: '3px 8px',
                background:
                  protocol === 'ws' ? 'var(--bg-secondary)' : 'transparent',
                border: 'none',
                color:
                  protocol === 'ws' ? 'var(--accent)' : 'var(--text-secondary)',
                cursor: 'pointer',
                borderRadius: '3px',
                fontWeight: protocol === 'ws' ? 600 : 400,
              }}
              onClick={() => handleProtocolToggle('ws')}
            >
              Raw WS
            </button>
            <button
              type="button"
              className={`pill-btn ${protocol === 'socketio' ? 'active' : ''}`}
              style={{
                fontSize: '11px',
                padding: '3px 8px',
                background:
                  protocol === 'socketio'
                    ? 'var(--bg-secondary)'
                    : 'transparent',
                border: 'none',
                color:
                  protocol === 'socketio'
                    ? 'var(--accent)'
                    : 'var(--text-secondary)',
                cursor: 'pointer',
                borderRadius: '3px',
                fontWeight: protocol === 'socketio' ? 600 : 400,
              }}
              onClick={() => handleProtocolToggle('socketio')}
            >
              Socket.IO
            </button>
          </div>

          {/* URL bar */}
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
            }}
          >
            <input
              type="text"
              className="text-input"
              style={{
                width: '100%',
                padding: '0 12px',
                fontFamily: 'var(--font-mono)',
                fontSize: '12px',
                height: '32px',
              }}
              value={urlInput}
              onChange={(e) => handleUrlInputChange(e.target.value)}
              placeholder={
                protocol === 'socketio'
                  ? `${appBaseUrl}/socket.io`
                  : `${appBaseUrl.replace(/^http/i, 'ws')}/ws`
              }
            />
          </div>

          {/* Status Badge */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 8px',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-primary)',
              border: '1px solid var(--border)',
              fontSize: '11px',
              fontFamily: 'var(--font-mono)',
            }}
          >
            <span
              className="status-dot"
              style={{
                background:
                  connStatus === 'connected'
                    ? 'var(--success)'
                    : connStatus === 'connecting'
                      ? 'var(--warning)'
                      : 'var(--text-muted)',
                boxShadow:
                  connStatus === 'connected'
                    ? '0 0 8px rgba(16, 185, 129, 0.4)'
                    : 'none',
              }}
            />
            <span
              style={{
                fontWeight: 600,
                color:
                  connStatus === 'connected'
                    ? 'var(--success)'
                    : connStatus === 'connecting'
                      ? 'var(--warning)'
                      : 'var(--text-muted)',
              }}
            >
              {connStatus.toUpperCase()}
            </span>
          </div>

          {/* Connect / Disconnect Action Button */}
          {connStatus === 'connected' ? (
            <button
              type="button"
              className="btn btn-secondary"
              style={{
                padding: '6px 14px',
                fontSize: '12px',
                color: 'var(--error)',
                borderColor: 'rgba(239, 68, 68, 0.3)',
                margin: 0,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
              onClick={disconnectWs}
            >
              <WifiOff size={13} /> Disconnect
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              style={{
                padding: '6px 14px',
                fontSize: '12px',
                margin: 0,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
              onClick={connectWs}
              disabled={connStatus === 'connecting' || !urlInput.trim()}
            >
              <Wifi size={13} />{' '}
              {connStatus === 'connecting' ? 'Connecting...' : 'Connect'}
            </button>
          )}

          {/* Expand Traffic button if collapsed */}
          {trafficCollapsed && (
            <button
              type="button"
              className="btn btn-ghost"
              style={{
                borderLeft: '1px solid var(--border)',
                padding: '0 10px',
                height: '32px',
                color: 'var(--text-secondary)',
                fontSize: '11px',
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
                marginLeft: 'auto',
              }}
              onClick={() => setTrafficCollapsed(false)}
              title="Expand Traffic Inspector"
            >
              <PanelRightOpen size={13} style={{ color: 'var(--accent)' }} />
              <span style={{ fontWeight: 500 }}>Traffic ({logs.length})</span>
            </button>
          )}
        </div>

        {/* ── Sub-Navigation Tabs (Message | Headers | Params | Auth | Settings) ─ */}
        <div className="tab-nav">
          <button
            type="button"
            className={`tab-btn ${activeComposerTab === 'message' ? 'active' : ''}`}
            onClick={() => setActiveComposerTab('message')}
          >
            <Zap size={12} />
            <span>Message</span>
          </button>
          <button
            type="button"
            className={`tab-btn ${activeComposerTab === 'headers' ? 'active' : ''}`}
            onClick={() => setActiveComposerTab('headers')}
          >
            <Sliders size={12} />
            <span>Headers</span>
            {activeHeadersCount > 0 && (
              <span
                className="nav-badge"
                style={{ padding: '0 4px', fontSize: '9px' }}
              >
                {activeHeadersCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`tab-btn ${activeComposerTab === 'params' ? 'active' : ''}`}
            onClick={() => setActiveComposerTab('params')}
          >
            <Search size={12} />
            <span>Params</span>
            {activeParamsCount > 0 && (
              <span
                className="nav-badge"
                style={{ padding: '0 4px', fontSize: '9px' }}
              >
                {activeParamsCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`tab-btn ${activeComposerTab === 'auth' ? 'active' : ''}`}
            onClick={() => setActiveComposerTab('auth')}
          >
            <Shield size={12} />
            <span>Auth</span>
            {authType !== 'none' && (
              <span
                style={{
                  width: '6px',
                  height: '6px',
                  borderRadius: '50%',
                  background: 'var(--accent)',
                  display: 'inline-block',
                }}
              />
            )}
          </button>
          <button
            type="button"
            className={`tab-btn ${activeComposerTab === 'settings' ? 'active' : ''}`}
            onClick={() => setActiveComposerTab('settings')}
          >
            <Settings size={12} />
            <span>Settings</span>
            {(settings.autoReconnect || settings.heartbeatEnabled) && (
              <span
                style={{
                  width: '6px',
                  height: '6px',
                  borderRadius: '50%',
                  background: 'var(--success)',
                  display: 'inline-block',
                }}
              />
            )}
          </button>
        </div>

        {/* ── Sub-Tab Content Area ──────────────────────────────────── */}
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            overflowY: 'auto',
            padding: '16px 20px',
            gap: '14px',
          }}
        >
          {/* TAB 1: MESSAGE COMPOSER */}
          {activeComposerTab === 'message' && (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
              }}
            >
              {protocol === 'socketio' && (
                <div className="form-group" style={{ margin: 0 }}>
                  <label
                    className="form-label"
                    style={{ fontSize: '11px', fontWeight: 600 }}
                  >
                    Event Name
                  </label>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <VariableInput
                      value={eventName}
                      onChange={setEventName}
                      variables={availableVariables}
                      placeholder="e.g. chat:message or {{wsEvent}}"
                      style={{ flex: 1 }}
                    />
                    {['message', 'chat', 'ping', 'subscribe', 'status'].map(
                      (chip) => (
                        <button
                          key={chip}
                          type="button"
                          className="btn btn-secondary"
                          style={{
                            padding: '4px 8px',
                            fontSize: '11px',
                            margin: 0,
                          }}
                          onClick={() => setEventName(chip)}
                        >
                          {chip}
                        </button>
                      ),
                    )}
                  </div>
                </div>
              )}

              {/* Message Payload Editor */}
              {(() => {
                const activeRoute = wsRoutes.find(
                  (r) => r.path === selectedRoutePath,
                );
                const activeRouteSchema = activeRoute?.schema?.message;

                return (
                  <div
                    style={{
                      flex: 1,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '8px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <label
                          className="form-label"
                          style={{
                            fontSize: '11px',
                            fontWeight: 600,
                            margin: 0,
                          }}
                        >
                          Message Payload
                        </label>

                        {/* Payload Type Selector */}
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '3px',
                            background: 'var(--bg-secondary)',
                            padding: '2px',
                            borderRadius: 'var(--radius-sm)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          {WS_PAYLOAD_TYPE_OPTIONS.map((opt) => {
                            const isActive = payloadType === opt.value;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                onClick={() => {
                                  setPayloadType(opt.value);
                                  if (
                                    opt.value === 'json' &&
                                    !messagePayload.trim()
                                  ) {
                                    setMessagePayload('{\n  \n}');
                                  } else if (
                                    opt.value === 'xml' &&
                                    (!messagePayload.trim() ||
                                      messagePayload.startsWith('{'))
                                  ) {
                                    setMessagePayload(
                                      '<?xml version="1.0" encoding="UTF-8"?>\n<message>\n  <event>ping</event>\n</message>',
                                    );
                                  } else if (
                                    opt.value === 'yaml' &&
                                    (!messagePayload.trim() ||
                                      messagePayload.startsWith('{'))
                                  ) {
                                    setMessagePayload(
                                      'event: ping\ntimestamp: ' +
                                        Date.now() +
                                        '\n',
                                    );
                                  } else if (
                                    opt.value === 'binary' &&
                                    (!messagePayload.trim() ||
                                      messagePayload.startsWith('{'))
                                  ) {
                                    setMessagePayload('SGVsbG8gV29ybGQ=');
                                  }
                                }}
                                style={{
                                  padding: '2px 7px',
                                  fontSize: '10.5px',
                                  borderRadius: '3px',
                                  border: 'none',
                                  background: isActive
                                    ? 'var(--bg-primary)'
                                    : 'transparent',
                                  color: isActive
                                    ? 'var(--accent)'
                                    : 'var(--text-muted)',
                                  cursor: 'pointer',
                                  fontWeight: isActive ? 600 : 400,
                                  boxShadow: isActive
                                    ? '0 1px 2px rgba(0,0,0,0.06)'
                                    : 'none',
                                  transition: 'all 0.15s ease',
                                }}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>

                        {binaryStatus && (
                          <span
                            style={{
                              fontSize: '10px',
                              color: binaryStatus.valid
                                ? 'var(--success)'
                                : 'var(--error)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                              padding: '1px 6px',
                              borderRadius: 'var(--radius-sm)',
                              background: binaryStatus.valid
                                ? 'rgba(16, 185, 129, 0.1)'
                                : 'rgba(239, 68, 68, 0.1)',
                            }}
                          >
                            {binaryStatus.valid
                              ? `✓ Decoded: ${binaryStatus.size} bytes`
                              : '⚠ Invalid Base64'}
                          </span>
                        )}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '5px',
                          flexWrap: 'wrap',
                        }}
                      >
                        {activeRouteSchema && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{
                              padding: '2px 7px',
                              fontSize: '10px',
                              margin: 0,
                              color: 'var(--accent)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                            }}
                            onClick={() => {
                              setPayloadType('json');
                              setMessagePayload(
                                JSON.stringify(activeRouteSchema, null, 2),
                              );
                            }}
                            title="Pre-fill message payload from route schema"
                          >
                            <Sparkles size={10} /> Fill Schema
                          </button>
                        )}

                        {['Ping', 'Subscribe', 'Echo'].map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className="btn btn-secondary"
                            style={{
                              padding: '2px 7px',
                              fontSize: '10px',
                              margin: 0,
                            }}
                            onClick={() => {
                              setPayloadType('json');
                              if (preset === 'Ping') {
                                setMessagePayload(
                                  '{\n  "event": "ping",\n  "timestamp": ' +
                                    Date.now() +
                                    '\n}',
                                );
                              } else if (preset === 'Subscribe') {
                                setMessagePayload(
                                  '{\n  "action": "subscribe",\n  "channel": "notifications"\n}',
                                );
                              } else {
                                setMessagePayload(
                                  '{\n  "type": "echo",\n  "message": "hello axiomify"\n}',
                                );
                              }
                            }}
                          >
                            {preset}
                          </button>
                        ))}

                        {payloadType !== 'none' && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{
                              padding: '2px 7px',
                              fontSize: '10px',
                              margin: 0,
                            }}
                            onClick={handleFormatPayload}
                            title={`Format & prettify ${payloadType.toUpperCase()}`}
                          >
                            Prettify
                          </button>
                        )}

                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{
                            padding: '2px 7px',
                            fontSize: '10px',
                            margin: 0,
                          }}
                          onClick={() => setMessagePayload('')}
                          title="Clear payload"
                        >
                          Clear
                        </button>
                      </div>
                    </div>

                    {/* Editor Content or None Empty State */}
                    {payloadType === 'none' ? (
                      <div
                        style={{
                          padding: '40px 20px',
                          textAlign: 'center',
                          background: 'var(--bg-secondary)',
                          borderRadius: 'var(--radius-sm)',
                          border: '1px dashed var(--border)',
                          flex: 1,
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <div
                          style={{
                            fontSize: '12px',
                            color: 'var(--text-muted)',
                            marginBottom: '10px',
                          }}
                        >
                          This message will be sent without a payload (empty
                          frame or event-only emission).
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ fontSize: '11px', padding: '4px 12px' }}
                          onClick={() => {
                            setPayloadType('json');
                            setMessagePayload(
                              '{\n  "event": "message",\n  "data": {}\n}',
                            );
                          }}
                        >
                          Add JSON Payload
                        </button>
                      </div>
                    ) : (
                      <div
                        style={{
                          flex: 1,
                          minHeight: '260px',
                          borderRadius: 'var(--radius-sm)',
                          overflow: 'hidden',
                          border: '1px solid var(--border)',
                          background: 'var(--bg-primary)',
                        }}
                      >
                        <Editor
                          height="260px"
                          language={
                            payloadType === 'json'
                              ? 'json'
                              : payloadType === 'xml'
                                ? 'xml'
                                : payloadType === 'yaml'
                                  ? 'yaml'
                                  : 'plaintext'
                          }
                          theme={isDark ? 'vs-dark' : 'light'}
                          value={messagePayload}
                          onChange={(val) => setMessagePayload(val || '')}
                          beforeMount={handleEditorWillMount}
                          onMount={handleEditorDidMount}
                          options={{
                            minimap: { enabled: false },
                            fontSize: 12,
                            fontFamily: 'var(--font-mono)',
                            scrollBeyondLastLine: false,
                            lineNumbers: 'on',
                            automaticLayout: true,
                            wordWrap: 'on',
                            tabSize: 2,
                            formatOnPaste: true,
                          }}
                        />
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Send Action Bar */}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  paddingTop: '8px',
                  borderTop: '1px solid var(--border)',
                }}
              >
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  Press{' '}
                  <kbd
                    style={{
                      background: 'var(--bg-secondary)',
                      padding: '2px 5px',
                      borderRadius: '3px',
                      border: '1px solid var(--border)',
                      fontSize: '10px',
                    }}
                  >
                    ⌘ + Enter
                  </kbd>{' '}
                  to send
                </span>
                <button
                  type="button"
                  className="btn"
                  onClick={handleSendMessage}
                  disabled={connStatus !== 'connected'}
                  style={{
                    padding: '7px 18px',
                    fontSize: '12px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    margin: 0,
                  }}
                >
                  <Send size={13} /> Send Frame
                </button>
              </div>
            </div>
          )}

          {/* TAB 2: REQUEST HEADERS */}
          {activeComposerTab === 'headers' && (
            <div
              style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <div>
                  <div
                    style={{
                      fontSize: '11px',
                      fontWeight: 600,
                      color: 'var(--text-muted)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.05em',
                    }}
                  >
                    Handshake &amp; Request Headers
                  </div>
                  <div
                    style={{
                      fontSize: '11.5px',
                      color: 'var(--text-secondary)',
                      marginTop: '2px',
                    }}
                  >
                    Headers transmitted during connection setup. Supports{' '}
                    <code>&#123;&#123;variable&#125;&#125;</code> substitution.
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ padding: '3px 8px', fontSize: '11px' }}
                    onClick={() =>
                      setHeaders([
                        ...headers,
                        {
                          key: 'Authorization',
                          value: 'Bearer {{token}}',
                          enabled: true,
                        },
                      ])
                    }
                  >
                    + Bearer Token
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ padding: '3px 8px', fontSize: '11px' }}
                    onClick={() =>
                      setHeaders([
                        ...headers,
                        {
                          key: 'Sec-WebSocket-Protocol',
                          value: 'graphql-transport-ws',
                          enabled: true,
                        },
                      ])
                    }
                  >
                    + Subprotocol
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ padding: '3px 8px', fontSize: '11px' }}
                    onClick={() =>
                      setHeaders([
                        ...headers,
                        {
                          key: 'X-API-Key',
                          value: '{{apiKey}}',
                          enabled: true,
                        },
                      ])
                    }
                  >
                    + API Key
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ padding: '3px 8px', fontSize: '11px' }}
                    onClick={() =>
                      setHeaders([
                        ...headers,
                        { key: '', value: '', enabled: true },
                      ])
                    }
                  >
                    <Plus size={11} /> Add Header
                  </button>
                </div>
              </div>

              {headers.length === 0 ? (
                <div
                  className="empty-state"
                  style={{
                    padding: '24px 0',
                    border: '1px dashed var(--border)',
                    borderRadius: 'var(--radius-sm)',
                    textAlign: 'center',
                  }}
                >
                  <span
                    style={{ fontSize: '12px', color: 'var(--text-muted)' }}
                  >
                    No handshake headers configured
                  </span>
                  <div style={{ marginTop: '8px' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ fontSize: '11px', padding: '4px 10px' }}
                      onClick={() =>
                        setHeaders([
                          {
                            key: 'User-Agent',
                            value: 'AxiomifyStudio/1.0',
                            enabled: true,
                          },
                        ])
                      }
                    >
                      <Plus size={11} /> Add Default User-Agent
                    </button>
                  </div>
                </div>
              ) : (
                <table className="kv-table">
                  <thead>
                    <tr>
                      <th style={{ width: '32px', textAlign: 'center' }}></th>
                      <th style={{ width: '38%' }}>Header Name</th>
                      <th>Value</th>
                      <th style={{ width: '36px', textAlign: 'center' }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {headers.map((h, i) => (
                      <tr key={i}>
                        <td style={{ textAlign: 'center' }}>
                          <input
                            type="checkbox"
                            checked={h.enabled !== false}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setHeaders((prev) =>
                                prev.map((item, idx) =>
                                  idx === i
                                    ? { ...item, enabled: checked }
                                    : item,
                                ),
                              );
                            }}
                            title={
                              h.enabled !== false
                                ? 'Disable header'
                                : 'Enable header'
                            }
                          />
                        </td>
                        <td>
                          <VariableInput
                            placeholder="Header Name (e.g. Authorization)"
                            value={h.key}
                            variables={availableVariables}
                            aria-label={`Header key ${i + 1}`}
                            style={{
                              border: 'none',
                              background: 'transparent',
                            }}
                            inputStyle={{
                              padding: '6px 8px',
                              background: 'transparent',
                              border: 'none',
                              outline: 'none',
                              fontSize: '12px',
                              fontFamily: 'var(--font-mono)',
                              opacity: h.enabled === false ? 0.5 : 1,
                            }}
                            onChange={(v) => {
                              setHeaders((prev) =>
                                prev.map((item, idx) =>
                                  idx === i ? { ...item, key: v } : item,
                                ),
                              );
                            }}
                          />
                        </td>
                        <td>
                          <VariableInput
                            placeholder="Header Value (e.g. Bearer {{token}})"
                            value={h.value}
                            variables={availableVariables}
                            aria-label={`Header value ${i + 1}`}
                            style={{
                              border: 'none',
                              background: 'transparent',
                            }}
                            inputStyle={{
                              padding: '6px 8px',
                              background: 'transparent',
                              border: 'none',
                              outline: 'none',
                              fontSize: '12px',
                              fontFamily: 'var(--font-mono)',
                              opacity: h.enabled === false ? 0.5 : 1,
                            }}
                            onChange={(v) => {
                              setHeaders((prev) =>
                                prev.map((item, idx) =>
                                  idx === i ? { ...item, value: v } : item,
                                ),
                              );
                            }}
                          />
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            style={{
                              padding: '4px',
                              color: 'var(--text-muted)',
                            }}
                            onClick={() =>
                              setHeaders(headers.filter((_, idx) => idx !== i))
                            }
                            title="Remove header"
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {/* Protocol Details Information Card */}
              <div
                style={{
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '10px 14px',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  fontSize: '11px',
                  color: 'var(--text-secondary)',
                }}
              >
                <Info
                  size={14}
                  style={{
                    color: 'var(--accent)',
                    marginTop: '2px',
                    flexShrink: 0,
                  }}
                />
                <div style={{ lineHeight: 1.5 }}>
                  {protocol === 'socketio' ? (
                    <span>
                      <strong>Socket.IO Handshake:</strong> Custom headers are
                      directly transmitted as <code>extraHeaders</code> (during
                      HTTP polling), synchronized into the <code>auth</code>{' '}
                      payload (accessible via <code>socket.handshake.auth</code>{' '}
                      across all transports), and query parameters so backend
                      middleware receives every header seamlessly.
                    </span>
                  ) : (
                    <span>
                      <strong>WebSocket Handshake:</strong> Handshake headers
                      are published natively through the Studio WebSocket Proxy
                      directly into the backend HTTP handshake (and forwarded to
                      URL query parameters fallback) so backend headers like{' '}
                      <code>Authorization</code> and <code>Platform</code> are
                      always published.
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: QUERY PARAMETERS */}
          {activeComposerTab === 'params' && (
            <div
              style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <div>
                  <div
                    style={{
                      fontSize: '11px',
                      fontWeight: 600,
                      color: 'var(--text-muted)',
                      textTransform: 'uppercase',
                      letterSpacing: '0.05em',
                    }}
                  >
                    URL Query Parameters
                  </div>
                  <div
                    style={{
                      fontSize: '11.5px',
                      color: 'var(--text-secondary)',
                      marginTop: '2px',
                    }}
                  >
                    Parameters appended to the connection URL (e.g.{' '}
                    <code>?room=main&amp;token=xyz</code>). Automatically synced
                    with the address bar.
                  </div>
                </div>

                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: '3px 8px', fontSize: '11px' }}
                  onClick={() => {
                    const next = [
                      ...queryParams,
                      { key: '', value: '', enabled: true },
                    ];
                    setQueryParams(next);
                    updateUrlFromParams(next);
                  }}
                >
                  <Plus size={11} /> Add Parameter
                </button>
              </div>

              {queryParams.length === 0 ? (
                <div
                  className="empty-state"
                  style={{
                    padding: '24px 0',
                    border: '1px dashed var(--border)',
                    borderRadius: 'var(--radius-sm)',
                    textAlign: 'center',
                  }}
                >
                  <span
                    style={{ fontSize: '12px', color: 'var(--text-muted)' }}
                  >
                    No query parameters appended to connection URL
                  </span>
                  <div style={{ marginTop: '8px' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ fontSize: '11px', padding: '4px 10px' }}
                      onClick={() => {
                        const next = [
                          { key: 'token', value: '{{token}}', enabled: true },
                        ];
                        setQueryParams(next);
                        updateUrlFromParams(next);
                      }}
                    >
                      <Plus size={11} /> Add token parameter
                    </button>
                  </div>
                </div>
              ) : (
                <table className="kv-table">
                  <thead>
                    <tr>
                      <th style={{ width: '32px', textAlign: 'center' }}></th>
                      <th style={{ width: '38%' }}>Parameter Key</th>
                      <th>Value</th>
                      <th style={{ width: '36px', textAlign: 'center' }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {queryParams.map((p, i) => (
                      <tr key={i}>
                        <td style={{ textAlign: 'center' }}>
                          <input
                            type="checkbox"
                            checked={p.enabled !== false}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              const next = queryParams.map((item, idx) =>
                                idx === i
                                  ? { ...item, enabled: checked }
                                  : item,
                              );
                              setQueryParams(next);
                              updateUrlFromParams(next);
                            }}
                            title={
                              p.enabled !== false
                                ? 'Disable parameter'
                                : 'Enable parameter'
                            }
                          />
                        </td>
                        <td>
                          <VariableInput
                            placeholder="Parameter Name"
                            value={p.key}
                            variables={availableVariables}
                            aria-label={`Param key ${i + 1}`}
                            style={{
                              border: 'none',
                              background: 'transparent',
                            }}
                            inputStyle={{
                              padding: '6px 8px',
                              background: 'transparent',
                              border: 'none',
                              outline: 'none',
                              fontSize: '12px',
                              fontFamily: 'var(--font-mono)',
                              opacity: p.enabled === false ? 0.5 : 1,
                            }}
                            onChange={(v) => {
                              const next = queryParams.map((item, idx) =>
                                idx === i ? { ...item, key: v } : item,
                              );
                              setQueryParams(next);
                              updateUrlFromParams(next);
                            }}
                          />
                        </td>
                        <td>
                          <VariableInput
                            placeholder="Parameter Value"
                            value={p.value}
                            variables={availableVariables}
                            aria-label={`Param value ${i + 1}`}
                            style={{
                              border: 'none',
                              background: 'transparent',
                            }}
                            inputStyle={{
                              padding: '6px 8px',
                              background: 'transparent',
                              border: 'none',
                              outline: 'none',
                              fontSize: '12px',
                              fontFamily: 'var(--font-mono)',
                              opacity: p.enabled === false ? 0.5 : 1,
                            }}
                            onChange={(v) => {
                              const next = queryParams.map((item, idx) =>
                                idx === i ? { ...item, value: v } : item,
                              );
                              setQueryParams(next);
                              updateUrlFromParams(next);
                            }}
                          />
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            style={{
                              padding: '4px',
                              color: 'var(--text-muted)',
                            }}
                            onClick={() => {
                              const next = queryParams.filter(
                                (_, idx) => idx !== i,
                              );
                              setQueryParams(next);
                              updateUrlFromParams(next);
                            }}
                            title="Remove parameter"
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* TAB 4: AUTHENTICATION */}
          {activeComposerTab === 'auth' && (
            <div
              style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}
            >
              <div className="form-group" style={{ margin: 0 }}>
                <label
                  className="form-label"
                  style={{ fontSize: '11px', fontWeight: 600 }}
                >
                  Authorization Type
                </label>
                <select
                  className="select-input"
                  style={{ width: '220px' }}
                  value={authType}
                  onChange={(e) => setAuthType(e.target.value as WsAuthType)}
                >
                  <option value="none">No Auth</option>
                  <option value="bearer">Bearer Token (JWT / API Token)</option>
                  <option value="basic">
                    Basic Auth (Username / Password)
                  </option>
                  <option value="apikey">API Key</option>
                </select>
              </div>

              {authType === 'bearer' && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                  }}
                >
                  <label
                    className="form-label"
                    style={{ fontSize: '11px', fontWeight: 600, margin: 0 }}
                  >
                    Bearer Token
                  </label>
                  <VariableInput
                    placeholder="e.g. {{token}} or eyJhbGci..."
                    value={bearerToken}
                    variables={availableVariables}
                    onChange={setBearerToken}
                  />
                  <div
                    style={{
                      fontSize: '11px',
                      color: 'var(--text-muted)',
                      lineHeight: 1.4,
                    }}
                  >
                    Injected into{' '}
                    <code>Authorization: Bearer &lt;token&gt;</code> header,
                    passed to Socket.IO <code>auth: &#123; token &#125;</code>,
                    and forwarded as <code>?token=&lt;token&gt;</code> in URL
                    query parameters.
                  </div>
                </div>
              )}

              {authType === 'basic' && (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gap: '12px',
                  }}
                >
                  <div className="form-group" style={{ margin: 0 }}>
                    <label
                      className="form-label"
                      style={{ fontSize: '11px', fontWeight: 600 }}
                    >
                      Username
                    </label>
                    <VariableInput
                      placeholder="Username (e.g. admin)"
                      value={basicUser}
                      variables={availableVariables}
                      onChange={setBasicUser}
                    />
                  </div>
                  <div className="form-group" style={{ margin: 0 }}>
                    <label
                      className="form-label"
                      style={{ fontSize: '11px', fontWeight: 600 }}
                    >
                      Password
                    </label>
                    <VariableInput
                      placeholder="Password"
                      type="password"
                      value={basicPass}
                      variables={availableVariables}
                      onChange={setBasicPass}
                    />
                  </div>
                </div>
              )}

              {authType === 'apikey' && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '1fr 1fr',
                      gap: '12px',
                    }}
                  >
                    <div className="form-group" style={{ margin: 0 }}>
                      <label
                        className="form-label"
                        style={{ fontSize: '11px', fontWeight: 600 }}
                      >
                        API Key Name
                      </label>
                      <VariableInput
                        placeholder="e.g. X-API-Key or api_key"
                        value={apiKeyName}
                        variables={availableVariables}
                        onChange={setApiKeyName}
                      />
                    </div>
                    <div className="form-group" style={{ margin: 0 }}>
                      <label
                        className="form-label"
                        style={{ fontSize: '11px', fontWeight: 600 }}
                      >
                        API Key Value
                      </label>
                      <VariableInput
                        placeholder="Value (e.g. {{apiKey}})"
                        value={apiKeyValue}
                        variables={availableVariables}
                        onChange={setApiKeyValue}
                      />
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '14px',
                    }}
                  >
                    <span
                      style={{
                        fontSize: '11px',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      Add To:
                    </span>
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px',
                        fontSize: '11px',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="radio"
                        name="wsApiKeyLocation"
                        value="header"
                        checked={apiKeyLocation === 'header'}
                        onChange={() => setApiKeyLocation('header')}
                      />
                      Request Header
                    </label>
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px',
                        fontSize: '11px',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="radio"
                        name="wsApiKeyLocation"
                        value="query"
                        checked={apiKeyLocation === 'query'}
                        onChange={() => setApiKeyLocation('query')}
                      />
                      Query Parameter
                    </label>
                  </div>
                </div>
              )}

              {authType !== 'none' && (
                <div
                  style={{
                    padding: '8px 12px',
                    background: 'rgba(99, 102, 241, 0.08)',
                    border: '1px solid var(--accent)',
                    borderRadius: 'var(--radius-sm)',
                    fontSize: '11px',
                    color: 'var(--accent-text)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <Lock size={12} />
                  <span>
                    Authentication will be automatically bundled into handshake
                    headers, query parameters, and Socket.IO auth credentials.
                  </span>
                </div>
              )}
            </div>
          )}

          {/* TAB 5: ADVANCED SETTINGS */}
          {activeComposerTab === 'settings' && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                gap: '14px',
              }}
            >
              {/* Card 1: Connection & Timing */}
              <div
                style={{
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <Clock size={13} style={{ color: 'var(--accent)' }} />
                  <span>Connection &amp; Timing</span>
                </div>

                <div className="form-group" style={{ margin: 0 }}>
                  <label
                    className="form-label"
                    style={{ fontSize: '11px', fontWeight: 500 }}
                  >
                    Connection Timeout (seconds)
                  </label>
                  <input
                    type="number"
                    className="text-input"
                    min={1}
                    max={120}
                    value={settings.connectionTimeout}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        connectionTimeout: Number(e.target.value) || 10,
                      })
                    }
                  />
                </div>

                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                    paddingTop: '6px',
                    borderTop: '1px solid var(--border)',
                  }}
                >
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      fontSize: '11.5px',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={settings.autoReconnect}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          autoReconnect: e.target.checked,
                        })
                      }
                    />
                    <span>Auto-Reconnect on Dropped Connection</span>
                  </label>

                  {settings.autoReconnect && (
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '1fr 1fr',
                        gap: '8px',
                        paddingLeft: '20px',
                      }}
                    >
                      <div>
                        <span
                          style={{
                            fontSize: '10px',
                            color: 'var(--text-muted)',
                          }}
                        >
                          Max Attempts
                        </span>
                        <input
                          type="number"
                          className="text-input"
                          min={1}
                          max={50}
                          value={settings.maxReconnectAttempts}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              maxReconnectAttempts: Number(e.target.value) || 5,
                            })
                          }
                          style={{ fontSize: '11px', padding: '3px 6px' }}
                        />
                      </div>
                      <div>
                        <span
                          style={{
                            fontSize: '10px',
                            color: 'var(--text-muted)',
                          }}
                        >
                          Interval (ms)
                        </span>
                        <input
                          type="number"
                          className="text-input"
                          min={500}
                          step={500}
                          value={settings.reconnectInterval}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              reconnectInterval: Number(e.target.value) || 3000,
                            })
                          }
                          style={{ fontSize: '11px', padding: '3px 6px' }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Card 2: Keep-Alive / Heartbeat Auto-Ping */}
              <div
                style={{
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <Activity size={13} style={{ color: 'var(--accent)' }} />
                  <span>Heartbeat / Auto-Ping</span>
                </div>

                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '11.5px',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={settings.heartbeatEnabled}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        heartbeatEnabled: e.target.checked,
                      })
                    }
                  />
                  <span>Send Periodic Ping Frame (Keep-Alive)</span>
                </label>

                {settings.heartbeatEnabled && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                    }}
                  >
                    <div>
                      <span
                        style={{
                          fontSize: '10.5px',
                          color: 'var(--text-muted)',
                        }}
                      >
                        Ping Interval (seconds)
                      </span>
                      <input
                        type="number"
                        className="text-input"
                        min={5}
                        max={300}
                        value={settings.heartbeatInterval}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            heartbeatInterval: Number(e.target.value) || 25,
                          })
                        }
                        style={{ fontSize: '11px' }}
                      />
                    </div>
                    <div>
                      <span
                        style={{
                          fontSize: '10.5px',
                          color: 'var(--text-muted)',
                        }}
                      >
                        Custom Ping Payload
                      </span>
                      <input
                        type="text"
                        className="text-input"
                        value={settings.heartbeatPayload}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            heartbeatPayload: e.target.value,
                          })
                        }
                        style={{
                          fontSize: '11px',
                          fontFamily: 'var(--font-mono)',
                        }}
                      />
                    </div>
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '10.5px',
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={settings.hideHeartbeatFrames}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            hideHeartbeatFrames: e.target.checked,
                          })
                        }
                      />
                      Hide heartbeat frames in traffic stream
                    </label>
                  </div>
                )}
              </div>

              {/* Card 3: Protocol Settings */}
              <div
                style={{
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <Globe size={13} style={{ color: 'var(--accent)' }} />
                  <span>Protocol Settings</span>
                </div>

                {protocol === 'socketio' ? (
                  <>
                    <div className="form-group" style={{ margin: 0 }}>
                      <label
                        className="form-label"
                        style={{ fontSize: '10.5px', fontWeight: 500 }}
                      >
                        Socket.IO Transports
                      </label>
                      <select
                        className="select-input"
                        value={settings.socketIoTransports}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            socketIoTransports: e.target
                              .value as WsSettings['socketIoTransports'],
                          })
                        }
                      >
                        <option value="all">
                          WebSocket &amp; Polling (Default)
                        </option>
                        <option value="websocket">WebSocket Only</option>
                        <option value="polling">Polling Only</option>
                      </select>
                    </div>

                    <div className="form-group" style={{ margin: 0 }}>
                      <label
                        className="form-label"
                        style={{ fontSize: '10.5px', fontWeight: 500 }}
                      >
                        Engine.IO Path
                      </label>
                      <input
                        type="text"
                        className="text-input"
                        value={settings.socketIoPath}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            socketIoPath: e.target.value,
                          })
                        }
                        placeholder="/socket.io"
                        style={{
                          fontSize: '11px',
                          fontFamily: 'var(--font-mono)',
                        }}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="form-group" style={{ margin: 0 }}>
                      <label
                        className="form-label"
                        style={{ fontSize: '10.5px', fontWeight: 500 }}
                      >
                        WebSocket Subprotocols (comma-separated)
                      </label>
                      <input
                        type="text"
                        className="text-input"
                        value={settings.subprotocols}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            subprotocols: e.target.value,
                          })
                        }
                        placeholder="e.g. graphql-transport-ws, soap"
                        style={{
                          fontSize: '11px',
                          fontFamily: 'var(--font-mono)',
                        }}
                      />
                    </div>

                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '11px',
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={settings.useStudioProxy}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            useStudioProxy: e.target.checked,
                          })
                        }
                      />
                      Publish handshake headers via Studio WebSocket Proxy
                      (recommended)
                    </label>

                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '11px',
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={settings.forwardHeadersToQueryParams}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            forwardHeadersToQueryParams: e.target.checked,
                          })
                        }
                      />
                      Forward headers as URL query parameters fallback
                    </label>
                  </>
                )}
              </div>

              {/* Card 4: Stream Buffer & Diagnostics */}
              <div
                style={{
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <Sliders size={13} style={{ color: 'var(--accent)' }} />
                  <span>Stream &amp; Diagnostics</span>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr',
                    gap: '8px',
                  }}
                >
                  <div>
                    <span
                      style={{ fontSize: '10px', color: 'var(--text-muted)' }}
                    >
                      Max Log Buffer
                    </span>
                    <select
                      className="select-input"
                      value={settings.maxLogFrames}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          maxLogFrames: Number(e.target.value) || 500,
                        })
                      }
                      style={{ fontSize: '11px' }}
                    >
                      <option value="100">100 frames</option>
                      <option value="250">250 frames</option>
                      <option value="500">500 frames</option>
                      <option value="1000">1000 frames</option>
                    </select>
                  </div>
                  <div>
                    <span
                      style={{ fontSize: '10px', color: 'var(--text-muted)' }}
                    >
                      Auto-Scroll
                    </span>
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '11px',
                        height: '32px',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={settings.autoScrollLogs}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            autoScrollLogs: e.target.checked,
                          })
                        }
                      />
                      <span>Enabled</span>
                    </label>
                  </div>
                </div>

                <div
                  style={{
                    paddingTop: '6px',
                    borderTop: '1px solid var(--border)',
                    fontSize: '11px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                    color: 'var(--text-muted)',
                  }}
                >
                  <div
                    style={{ display: 'flex', justifyContent: 'space-between' }}
                  >
                    <span>Active Protocol:</span>
                    <span
                      style={{ color: 'var(--text-primary)', fontWeight: 600 }}
                    >
                      {protocol === 'socketio'
                        ? 'Socket.IO Client'
                        : 'Raw WebSocket'}
                    </span>
                  </div>
                  <div
                    style={{ display: 'flex', justifyContent: 'space-between' }}
                  >
                    <span>Frames Sent / Recv:</span>
                    <span
                      style={{
                        color: 'var(--text-primary)',
                        fontFamily: 'var(--font-mono)',
                      }}
                    >
                      ↑ {framesSentCount} / ↓ {framesRecvCount}
                    </span>
                  </div>
                  {activeSocketId && (
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span>Socket ID:</span>
                      <span
                        style={{
                          color: 'var(--accent)',
                          fontFamily: 'var(--font-mono)',
                        }}
                      >
                        {activeSocketId}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </main>

      {/* ── Pane 3: Right Traffic Inspector ─────────────────────────── */}
      {(!trafficCollapsed || mobileWsPane === 'traffic') && (
        <section
          className="ws-traffic-inspector"
          style={{ gridArea: 'traffic', gridColumn: 3 }}
        >
          {/* Stream Toolbar */}
          <div
            style={{
              padding: '10px 14px',
              borderBottom: '1px solid var(--border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              background: 'var(--bg-primary)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Activity size={13} style={{ color: 'var(--accent)' }} />
              <span
                style={{
                  fontSize: '11px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.06em',
                  color: 'var(--text-secondary)',
                }}
              >
                Live Traffic ({logs.length})
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <div
                style={{
                  display: 'flex',
                  background: 'var(--bg-secondary)',
                  padding: '2px',
                  borderRadius: 'var(--radius-sm)',
                  border: '1px solid var(--border)',
                }}
              >
                {(['all', 'in', 'out', 'assertion'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    style={{
                      fontSize: '10px',
                      padding: '2px 6px',
                      border: 'none',
                      background:
                        frameFilter === mode
                          ? 'var(--bg-primary)'
                          : 'transparent',
                      color:
                        frameFilter === mode
                          ? 'var(--accent)'
                          : 'var(--text-muted)',
                      borderRadius: '3px',
                      cursor: 'pointer',
                      fontWeight: frameFilter === mode ? 600 : 400,
                    }}
                    onClick={() => setFrameFilter(mode)}
                  >
                    {mode === 'all'
                      ? 'All'
                      : mode === 'in'
                        ? '↓ IN'
                        : mode === 'out'
                          ? '↑ OUT'
                          : 'Rules'}
                  </button>
                ))}
              </div>

              <button
                type="button"
                className="btn btn-secondary"
                style={{
                  padding: '3px 8px',
                  fontSize: '10px',
                  margin: 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
                onClick={clearLogs}
                title="Clear traffic stream"
              >
                <Trash2 size={11} /> Clear
              </button>

              <button
                type="button"
                className="btn btn-ghost"
                style={{
                  padding: '3px 5px',
                  color: 'var(--text-muted)',
                  height: 'auto',
                  marginLeft: '4px',
                }}
                onClick={() => setTrafficCollapsed(true)}
                title="Collapse Traffic Inspector"
              >
                <PanelRightClose size={13} />
              </button>
            </div>
          </div>

          {/* Traffic Frame Stream */}
          <div
            ref={logsContainerRef}
            style={{
              flex: 1,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            {logs.length === 0 ? (
              <div
                style={{
                  padding: '80px 20px',
                  textAlign: 'center',
                  color: 'var(--text-muted)',
                  fontSize: '12px',
                }}
              >
                <Activity
                  size={24}
                  style={{ opacity: 0.3, marginBottom: '8px' }}
                />
                <div>No frames recorded yet.</div>
                <div
                  style={{
                    fontSize: '11px',
                    marginTop: '4px',
                    color: 'var(--text-secondary)',
                  }}
                >
                  Connect to a WebSocket route to monitor live traffic.
                </div>
              </div>
            ) : (
              logs
                .filter((log) => {
                  if (frameFilter === 'in') return log.type === 'received';
                  if (frameFilter === 'out') return log.type === 'sent';
                  if (frameFilter === 'assertion')
                    return log.payload.includes('[ASSERTION');
                  return true;
                })
                .map((log, i) => {
                  const isSent = log.type === 'sent';
                  const isReceived = log.type === 'received';
                  const isAssertion = log.payload.includes('[ASSERTION');
                  const isSelected = selectedFrame === log;

                  return (
                    <div
                      key={i}
                      className={`ws-frame-row ${isSent ? 'is-sent' : isReceived ? 'is-recv' : ''}`}
                      style={{
                        cursor: 'pointer',
                        background: isSelected
                          ? 'var(--bg-tertiary)'
                          : undefined,
                      }}
                      onClick={() => setSelectedFrame(log)}
                    >
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '4px',
                          flexShrink: 0,
                        }}
                      >
                        {isSent ? (
                          <span className="ws-dir-badge sent">↑ OUT</span>
                        ) : isReceived ? (
                          <span className="ws-dir-badge recv">↓ IN</span>
                        ) : isAssertion ? (
                          <span
                            className="ws-dir-badge"
                            style={{
                              background: log.payload.includes('PASSED')
                                ? 'rgba(16, 185, 129, 0.12)'
                                : 'rgba(239, 68, 68, 0.12)',
                              color: log.payload.includes('PASSED')
                                ? 'var(--success)'
                                : 'var(--error)',
                            }}
                          >
                            {log.payload.includes('PASSED')
                              ? '✓ PASS'
                              : '✗ FAIL'}
                          </span>
                        ) : (
                          <span
                            className="ws-dir-badge"
                            style={{
                              background: 'var(--bg-primary)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            INFO
                          </span>
                        )}
                        <span
                          style={{
                            fontSize: '10px',
                            color: 'var(--text-muted)',
                          }}
                        >
                          {log.time}
                        </span>
                      </div>

                      <div style={{ flex: 1, minWidth: 0 }}>
                        <pre
                          style={{
                            margin: 0,
                            fontSize: '11.5px',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-all',
                            color: 'var(--text-primary)',
                            maxHeight: isSelected ? 'none' : '65px',
                            overflow: 'hidden',
                          }}
                        >
                          {log.payload}
                        </pre>
                      </div>
                    </div>
                  );
                })
            )}
          </div>

          {/* Docked Frame Inspector Panel (When a frame is selected) */}
          {selectedFrame &&
            (() => {
              const activeRoute = wsRoutes.find(
                (r) => r.path === selectedRoutePath,
              );
              const activeMessageSchema = activeRoute?.schema?.message;

              let frameJsonPayload: any = null;
              let parseError: string | null = null;
              let rawJson = selectedFrame.payload;

              if (selectedFrame.payload.startsWith('Event: ')) {
                const parts = selectedFrame.payload.split(' | Payload: ');
                if (parts.length > 1) {
                  rawJson = parts[1];
                }
              }

              try {
                frameJsonPayload = JSON.parse(rawJson);
              } catch (e: any) {
                parseError = e.message;
              }

              const validationErrors =
                activeMessageSchema && frameJsonPayload && !parseError
                  ? validateJsonSchema(frameJsonPayload, activeMessageSchema)
                  : [];

              return (
                <div
                  style={{
                    borderTop: '2px solid var(--border)',
                    background: 'var(--bg-primary)',
                    padding: '12px 14px',
                    maxHeight: '280px',
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        textTransform: 'uppercase',
                        letterSpacing: '0.05em',
                        color: 'var(--text-secondary)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      <Search size={12} /> Frame Inspector
                    </span>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{
                          padding: '2px 8px',
                          fontSize: '10px',
                          margin: 0,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                        }}
                        onClick={() => {
                          setMessagePayload(rawJson);
                          setActiveComposerTab('message');
                        }}
                        title="Load this frame payload into composer"
                      >
                        <Zap size={10} /> Use in Composer
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{
                          padding: '2px 8px',
                          fontSize: '10px',
                          margin: 0,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                        }}
                        onClick={() => {
                          navigator.clipboard.writeText(rawJson);
                          setCopiedPayload(true);
                          setTimeout(() => setCopiedPayload(false), 1500);
                        }}
                      >
                        {copiedPayload ? (
                          <Check
                            size={10}
                            style={{ color: 'var(--success)' }}
                          />
                        ) : (
                          <Copy size={10} />
                        )}
                        {copiedPayload ? 'Copied' : 'Copy'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{
                          padding: '2px 6px',
                          fontSize: '10px',
                          margin: 0,
                        }}
                        onClick={() => setSelectedFrame(null)}
                      >
                        ✕
                      </button>
                    </div>
                  </div>

                  {/* Schema Validation Status */}
                  {selectedFrame.type !== 'sent' &&
                  selectedFrame.type !== 'received' ? (
                    <div
                      style={{ fontSize: '10.5px', color: 'var(--text-muted)' }}
                    >
                      System event frames do not have payload schemas.
                    </div>
                  ) : !activeMessageSchema ? (
                    <div
                      style={{
                        fontSize: '10.5px',
                        color: 'var(--text-muted)',
                        background: 'var(--bg-secondary)',
                        padding: '6px 8px',
                        borderRadius: 'var(--radius-sm)',
                      }}
                    >
                      No Zod schema registered for messages on this route.
                    </div>
                  ) : parseError ? (
                    <div
                      style={{
                        fontSize: '10.5px',
                        color: 'var(--error)',
                        background: 'rgba(239, 68, 68, 0.08)',
                        padding: '6px 8px',
                        borderRadius: 'var(--radius-sm)',
                        border: '1px solid rgba(239, 68, 68, 0.2)',
                      }}
                    >
                      Failed to parse JSON: {parseError}
                    </div>
                  ) : validationErrors.length > 0 ? (
                    <div
                      style={{
                        fontSize: '10.5px',
                        color: 'var(--error)',
                        background: 'rgba(239, 68, 68, 0.08)',
                        padding: '6px 8px',
                        borderRadius: 'var(--radius-sm)',
                        border: '1px solid rgba(239, 68, 68, 0.2)',
                      }}
                    >
                      <div
                        style={{
                          fontWeight: 600,
                          display: 'flex',
                          alignItems: 'center',
                          gap: '5px',
                        }}
                      >
                        <AlertTriangle size={11} /> Schema Validation Failed (
                        {validationErrors.length} errors)
                      </div>
                      <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                        {validationErrors.map((err, idx) => (
                          <li key={idx}>{err}</li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <div
                      style={{
                        fontSize: '10.5px',
                        color: 'var(--success)',
                        background: 'rgba(16, 185, 129, 0.08)',
                        padding: '6px 8px',
                        borderRadius: 'var(--radius-sm)',
                        border: '1px solid rgba(16, 185, 129, 0.2)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px',
                        fontWeight: 600,
                      }}
                    >
                      <CheckCircle2 size={11} /> Valid according to registered
                      Zod schema
                    </div>
                  )}

                  {/* Formatted JSON Payload */}
                  <pre
                    style={{
                      margin: 0,
                      padding: '8px',
                      background: 'var(--bg-secondary)',
                      border: '1px solid var(--border)',
                      borderRadius: 'var(--radius-sm)',
                      fontFamily: 'var(--font-mono)',
                      fontSize: '11px',
                      whiteSpace: 'pre-wrap',
                      maxHeight: '140px',
                      overflowY: 'auto',
                    }}
                  >
                    {parseError
                      ? rawJson
                      : JSON.stringify(frameJsonPayload, null, 2)}
                  </pre>
                </div>
              );
            })()}
        </section>
      )}

      {/* Collapsed Rail for Traffic Inspector */}
      {trafficCollapsed && (
        <div
          role="button"
          tabIndex={0}
          className="collapsed-section-rail right"
          style={{ gridArea: 'traffic', gridColumn: 3 }}
          onClick={() => setTrafficCollapsed(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') setTrafficCollapsed(false);
          }}
          title="Click to expand Traffic Inspector"
        >
          <PanelRightOpen size={14} />
          <span className="rail-label">Traffic ({logs.length})</span>
        </div>
      )}
    </div>
  );
};

function validateJsonSchema(data: any, schema: any, path = ''): string[] {
  if (!schema) return [];
  const errors: string[] = [];

  const expectedType = schema.type;
  if (expectedType) {
    const actualType = typeof data;
    if (expectedType === 'array') {
      if (!Array.isArray(data)) {
        errors.push(`Field '${path || 'root'}' should be an array`);
        return errors;
      }
    } else if (expectedType === 'integer') {
      if (!Number.isInteger(data)) {
        errors.push(`Field '${path || 'root'}' should be an integer`);
        return errors;
      }
    } else if (expectedType === 'number') {
      if (typeof data !== 'number') {
        errors.push(`Field '${path || 'root'}' should be a number`);
        return errors;
      }
    } else if (expectedType === 'object') {
      if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        errors.push(`Field '${path || 'root'}' should be an object`);
        return errors;
      }
    } else if (actualType !== expectedType) {
      errors.push(
        `Field '${path || 'root'}' should be a ${expectedType}, got ${actualType}`,
      );
      return errors;
    }
  }

  if (schema.properties && typeof data === 'object' && data !== null) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in data) || data[reqKey] === undefined) {
          errors.push(
            `Field '${path ? `${path}.${reqKey}` : reqKey}' is required`,
          );
        }
      }
    }

    for (const [key, value] of Object.entries(data)) {
      if (schema.properties[key]) {
        errors.push(
          ...validateJsonSchema(
            value,
            schema.properties[key],
            path ? `${path}.${key}` : key,
          ),
        );
      }
    }
  }

  if (schema.items && Array.isArray(data)) {
    data.forEach((item, idx) => {
      errors.push(
        ...validateJsonSchema(item, schema.items, `${path || 'root'}[${idx}]`),
      );
    });
  }

  return errors;
}

function formatXml(xml: string): string {
  let formatted = '';
  let indent = '';
  const tab = '  ';
  xml.split(/>\s*</).forEach((node) => {
    if (node.match(/^\/\w/)) indent = indent.substring(tab.length);
    formatted += indent + '<' + node + '>\r\n';
    if (node.match(/^<?\w[^>]*[^/]$/)) indent += tab;
  });
  return formatted.substring(1, formatted.length - 2);
}

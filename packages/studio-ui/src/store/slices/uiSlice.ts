import { createSlice, PayloadAction } from '@reduxjs/toolkit';

export interface UIState {
  activeTab: string;
  isDark: boolean;
  commandPaletteOpen: boolean;
  routeModalOpen: boolean;
  sidebarCollapsed: boolean;
}

export const VALID_STUDIO_TABS = new Set([
  'tester',
  'ws-tester',
  'playground',
  'routes',
  'openapi',
  'schemas',
  'contracts',
  'services',
  'middlewares',
  'architecture',
  'events',
  'hooks',
  'logs',
  'errors',
  'analytics',
  'performance',
  'tracing',
  'recorder',
  'health',
  'security',
  'jobs',
  'sdk-impact',
  'quality',
  'ai',
  'config',
]);

export const STUDIO_TAB_STORAGE_KEY = 'axiomify_studio_tab';

export function getInitialActiveTab(): string {
  if (typeof window !== 'undefined') {
    try {
      const params = new URLSearchParams(window.location.search);
      const urlTab =
        params.get('tab') || window.location.hash.replace(/^#\/?/, '');
      if (urlTab && VALID_STUDIO_TABS.has(urlTab)) {
        return urlTab;
      }
      const savedTab = localStorage.getItem(STUDIO_TAB_STORAGE_KEY);
      if (savedTab && VALID_STUDIO_TABS.has(savedTab)) {
        return savedTab;
      }
    } catch {
      // ignore
    }
  }
  return 'tester';
}

const initialState: UIState = {
  activeTab: getInitialActiveTab(),
  isDark: true,
  commandPaletteOpen: false,
  routeModalOpen: false,
  sidebarCollapsed: false,
};

export const uiSlice = createSlice({
  name: 'ui',
  initialState,
  reducers: {
    setActiveTab: (state, action: PayloadAction<string>) => {
      state.activeTab = action.payload;
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(STUDIO_TAB_STORAGE_KEY, action.payload);
        } catch {
          // ignore
        }
      }
    },
    toggleTheme: (state) => {
      state.isDark = !state.isDark;
    },
    setTheme: (state, action: PayloadAction<boolean>) => {
      state.isDark = action.payload;
    },
    setCommandPaletteOpen: (state, action: PayloadAction<boolean>) => {
      state.commandPaletteOpen = action.payload;
    },
    setRouteModalOpen: (state, action: PayloadAction<boolean>) => {
      state.routeModalOpen = action.payload;
    },
    setSidebarCollapsed: (state, action: PayloadAction<boolean>) => {
      state.sidebarCollapsed = action.payload;
    },
    toggleSidebar: (state) => {
      state.sidebarCollapsed = !state.sidebarCollapsed;
    },
  },
});

export const {
  setActiveTab,
  toggleTheme,
  setTheme,
  setCommandPaletteOpen,
  setRouteModalOpen,
  setSidebarCollapsed,
  toggleSidebar,
} = uiSlice.actions;

export default uiSlice.reducer;

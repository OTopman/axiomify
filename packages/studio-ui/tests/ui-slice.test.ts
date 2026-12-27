import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getInitialActiveTab,
  setActiveTab,
  STUDIO_TAB_STORAGE_KEY,
  uiSlice,
  VALID_STUDIO_TABS,
} from '../src/store/slices/uiSlice';

describe('UI Slice Tab Persistence & Initialization', () => {
  const originalWindow = (globalThis as any).window;
  const originalLocalStorage = globalThis.localStorage;

  let mockStorage: Map<string, string>;

  beforeEach(() => {
    mockStorage = new Map<string, string>();
    const storageObj = {
      getItem: (k: string) => mockStorage.get(k) || null,
      setItem: (k: string, v: string) => {
        mockStorage.set(k, v);
      },
      removeItem: (k: string) => {
        mockStorage.delete(k);
      },
      clear: () => mockStorage.clear(),
      key: (i: number) => Array.from(mockStorage.keys())[i] || null,
      length: 0,
    };

    globalThis.localStorage = storageObj as any;
    (globalThis as any).window = {
      location: {
        search: '',
        hash: '',
        pathname: '/',
      },
      localStorage: storageObj,
    };
  });

  afterEach(() => {
    (globalThis as any).window = originalWindow;
    globalThis.localStorage = originalLocalStorage;
  });

  it('defaults to "tester" when neither URL nor localStorage has a tab', () => {
    expect(getInitialActiveTab()).toBe('tester');
  });

  it('restores tab from URL search parameters on refresh', () => {
    (globalThis as any).window.location.search = '?tab=ws-tester';
    expect(getInitialActiveTab()).toBe('ws-tester');
  });

  it('restores tab from URL hash if query param is not set', () => {
    (globalThis as any).window.location.hash = '#playground';
    expect(getInitialActiveTab()).toBe('playground');
  });

  it('restores tab from localStorage when URL has no tab', () => {
    mockStorage.set(STUDIO_TAB_STORAGE_KEY, 'openapi');
    expect(getInitialActiveTab()).toBe('openapi');
  });

  it('prioritizes URL search parameter over localStorage', () => {
    mockStorage.set(STUDIO_TAB_STORAGE_KEY, 'logs');
    (globalThis as any).window.location.search = '?tab=ws-tester';
    expect(getInitialActiveTab()).toBe('ws-tester');
  });

  it('ignores invalid tab values and falls back safely to "tester"', () => {
    (globalThis as any).window.location.search =
      '?tab=malicious-or-unknown-tab';
    mockStorage.set(STUDIO_TAB_STORAGE_KEY, 'invalid-tab-name');
    expect(getInitialActiveTab()).toBe('tester');
  });

  it('saves tab to localStorage when setActiveTab is dispatched', () => {
    const initialState = {
      activeTab: 'tester',
      isDark: true,
      commandPaletteOpen: false,
      routeModalOpen: false,
      sidebarCollapsed: false,
    };

    const nextState = uiSlice.reducer(initialState, setActiveTab('ws-tester'));
    expect(nextState.activeTab).toBe('ws-tester');
    expect(mockStorage.get(STUDIO_TAB_STORAGE_KEY)).toBe('ws-tester');
  });

  it('includes all major tabs in VALID_STUDIO_TABS', () => {
    expect(VALID_STUDIO_TABS.has('tester')).toBe(true);
    expect(VALID_STUDIO_TABS.has('ws-tester')).toBe(true);
    expect(VALID_STUDIO_TABS.has('playground')).toBe(true);
    expect(VALID_STUDIO_TABS.has('routes')).toBe(true);
    expect(VALID_STUDIO_TABS.has('logs')).toBe(true);
    expect(VALID_STUDIO_TABS.has('openapi')).toBe(true);
  });
});

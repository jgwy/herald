import { createContext, useContext } from 'react';
import type { AppState, Connections, Space } from './types';

export interface AppContextValue {
  state: AppState;
  spaces: Space[];
  connections: Connections;
  spaceName: (id: string | null | undefined) => string;
  refresh: () => Promise<void>;
  navigate: (path: string) => void;
  /** Run an action, show a toast (success or error), then refresh state. Returns false on failure. */
  run: (action: () => Promise<unknown>, success?: string) => Promise<boolean>;
  openTask: (id: string) => void;
  newTask: (spaceId?: string) => void;
}

export const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error('AppContext missing');
  return value;
}

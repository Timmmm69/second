import { createContext, useContext } from "react";
import type { Category, Item, Settings, User } from "./types";
import type { ShopEvent } from "../shared/shop-analytics.js";
export interface AppContextValue {
  track: (event: ShopEvent, itemId?: string) => void;
  user: User | null;
  authLoading: boolean;
  dev: boolean;
  demo: boolean;
  settings: Settings | null;
  categories: Category[];
  refreshCategories: () => Promise<void>;
  refreshSettings: () => Promise<void>;
  selection: Item[];
  selectionIds: string[];
  setSelection: (ids: string[] | ((current: string[]) => string[])) => Promise<void>;
  refreshSelection: () => Promise<void>;
  refreshEvents: () => void;
  go: (path: string) => void;
  path: string;
  refreshUser: () => Promise<void>;
  toast: (text: string) => void;
  authenticated: () => boolean;
  offline: boolean;
}
export const AppContext = createContext<AppContextValue | null>(null);
export function useApp() {
  const context = useContext(AppContext);
  if (!context) throw new Error("App context missing");
  return context;
}

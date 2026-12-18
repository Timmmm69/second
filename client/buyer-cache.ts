import type { Item } from "./types";

export const catalogPhotoWidth = 480;
export const emptyCatalog: Item[] = [];
export type CatalogPage = {
  filterKey: string;
  items: Item[];
  cursor: string;
  next: string | null;
  receivedAt: number;
};
export let catalogCache: CatalogPage | null = null;
export const itemDetails = new Map<string, { item: Item; receivedAt: number }>();
export function invalidateCatalog() {
  catalogCache = null;
  itemDetails.clear();
}
export function getCatalogItem(id: string) { return catalogCache?.items.find(item => item.id === id); }
export function cacheCatalog(page: CatalogPage) { catalogCache = page; }

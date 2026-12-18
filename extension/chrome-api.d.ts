/** The Chrome APIs used by this extension. Storage values are untrusted at read time. */
interface TxtliChromeStorageArea {
  get(keys: readonly string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

declare const chrome: {
  runtime: { onInstalled: { addListener(listener: () => void): void } };
  contextMenus: {
    create(properties: { id: string; title: string; contexts: string[] }): void;
    onClicked: {
      addListener(listener: (info: { menuItemId: string | number; selectionText?: string }, tab?: { id?: number }) => void): void;
    };
  };
  scripting: {
    executeScript<T>(injection: { target: { tabId: number }; func: () => T }): Promise<Array<{ result?: T }>>;
  };
  storage: { local: TxtliChromeStorageArea; session: TxtliChromeStorageArea };
  windows: { create(properties: { url: string; type: 'popup'; width: number; height: number }): Promise<unknown> };
  tabs: { create(properties: { url: string }): Promise<unknown> };
};

declare global {
    interface Window {
        __TAURI_INTERNALS__?: {
            invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
    }
}
export declare function App(): import("react").JSX.Element;
//# sourceMappingURL=App.d.ts.map
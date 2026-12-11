import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
export type InspectorTab = 'fleet' | 'git' | 'terminal' | 'preview' | 'settings';
export declare function InspectorPanels(props: {
    readonly client: GoodVibesClient;
    readonly state: ClientRuntimeState;
    readonly activeTab: InspectorTab;
    readonly onSelectTab: (tab: InspectorTab) => void;
    readonly activeCwd: string;
    readonly activeSessionId?: string | undefined;
}): import("react").JSX.Element;
//# sourceMappingURL=InspectorPanels.d.ts.map
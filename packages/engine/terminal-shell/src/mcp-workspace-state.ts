import type { McpWorkspaceFormField } from './mcp-workspace-model.js';
export type { McpWorkspaceFormField } from './mcp-workspace-model.js';
/** Common MCP workspace state and inspection; each product retains its write authority. */
import type { McpApi, McpServerConfig, RegisteredTool } from '@goodvibes/engine/platform/platform/mcp';
import type { ShellPathService } from '@goodvibes/engine/platform/platform/runtime/shell';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import {
  MCP_ROLES,
  MCP_FORM_TRUST_MODES,
  nextEnumValue,
  mergeServers,
  type McpWorkspaceActionRow,
  type McpWorkspaceRow,
  type McpWorkspaceServerRow,
  type McpWorkspaceSnapshot,
  type McpWorkspaceFormBase,
} from './mcp-workspace-model.js';
export type McpWorkspaceMode<Extra extends string = never> = 'browse' | 'form' | 'delete-confirm' | Extra;

export interface McpWorkspaceStatePorts<Context, Form extends McpWorkspaceFormBase> {
  readonly api: (context: Context) => Pick<
    McpApi,
    | 'getEffectiveConfig'
    | 'listServerSecurity'
    | 'listAllTools'
    | 'getServerOAuthDiscovery'
    | 'authenticateServerOAuth'
    | 'repinServerTools'
  >;
  readonly paths: (context: Context) => ShellPathService;
  readonly createForm: (server?: McpServerConfig | undefined) => Form;
  readonly showToolStatusOnOpen: boolean;
  readonly formStatus: {
    readonly add: string;
    readonly edit: (name: string, scope: 'project' | 'global', hasLaunch: boolean) => string;
    readonly remove: (name: string, scope: 'project' | 'global') => string;
  };
  readonly requestRender: (context: Context) => void;
  /**
   * The connected servers as the runtime store holds them (it follows MCP_CONNECTED and
   * MCP_DISCONNECTED), and its change feed: while the screen is open, a server that connects
   * or drops updates the rows and the tools with no key.
   */
  readonly connections?: ((context: Context) => {
    readonly connected: () => readonly string[];
    readonly subscribe: (listener: () => void) => () => void;
  }) | undefined;
}
function isTextField(field: string): field is 'name' | 'command' | 'args' | 'env' | 'allowedPaths' | 'allowedHosts' | 'deniedTools' {
  return (
    field === 'name' || field === 'command' || field === 'args' || field === 'env' || field === 'allowedPaths' || field === 'allowedHosts'
    || field === 'deniedTools'
  );
}
export abstract class McpWorkspaceState<Context, Form extends McpWorkspaceFormBase, ExtraMode extends string = never> {
  public active = false;
  public mode: McpWorkspaceMode<ExtraMode> = 'browse';
  public selectedIndex = 0;
  public formIndex = 0;
  public form: Form;
  public editingServerName: string | null = null;
  public tools: readonly RegisteredTool[] = [];
  public loadingTools = false;
  /** Which tool refresh is the live one; close() and every new refresh move it on. */
  private refreshGeneration = 0;
  public lastError: string | null = null;
  public query = '';
  protected lastSelectedServerName: string | null = null;
  protected context: Context | null = null;
  protected snapshot: McpWorkspaceSnapshot = {
    projectPath: '',
    globalPath: '',
    effectiveConfig: { servers: [], locations: [] },
    servers: [],
  };
  constructor(private readonly ports: McpWorkspaceStatePorts<Context, Form>) {
    this.form = ports.createForm();
  }
  abstract get rows(): readonly McpWorkspaceRow[];
  abstract get formFields(): readonly McpWorkspaceFormField<'confirm'>[];
  protected abstract publishStatus(text: string, tone?: ('info' | 'warning' | 'error') | undefined): void;
  abstract reloadRuntime(): Promise<void>;
  openAddForm(): void {
    this.mode = 'form';
    this.formIndex = 0;
    this.editingServerName = null;
    this.form = this.ports.createForm();
    this.publishStatus(this.ports.formStatus.add);
  }
  openEditForm(serverName: string): void {
    const entry = this.snapshot.effectiveConfig.servers.find((item) => item.server.name === serverName);
    this.mode = 'form';
    this.formIndex = 0;
    this.editingServerName = serverName;
    const scope = entry?.source.scope === 'global' ? 'global' : 'project';
    this.form = { ...this.ports.createForm(entry?.server), scope };
    this.publishStatus(this.ports.formStatus.edit(serverName, scope, entry !== undefined), entry ? 'info' : 'warning');
  }
  requestDelete(serverName: string): void {
    this.mode = 'delete-confirm';
    this.editingServerName = serverName;
    const entry = this.snapshot.effectiveConfig.servers.find((item) => item.server.name === serverName);
    const scope = entry?.source.scope === 'global' ? 'global' : 'project';
    this.publishStatus(this.ports.formStatus.remove(serverName, scope));
  }
  open(context: Context): void {
    this.context = context;
    this.active = true;
    this.mode = 'browse';
    this.selectedIndex = 0;
    this.formIndex = 0;
    this.lastError = null;
    this.query = '';
    this.lastSelectedServerName = null;
    this.refreshSnapshot();
    this.rememberSelectedServer();
    void this.refreshTools(this.ports.showToolStatusOnOpen);
    this.watchConnections(context);
  }
  /** Stops following the connected servers; set while the screen is open. */
  private unwatchConnections: () => void = () => {};
  private watchConnections(context: Context): void {
    this.unwatchConnections();
    const feed = this.ports.connections?.(context);
    if (!feed) return;
    let seen = feed.connected().join('\n');
    this.unwatchConnections = feed.subscribe(() => {
      if (!this.active || this.context !== context) return;
      const now = feed.connected().join('\n');
      if (now === seen) return;
      seen = now;
      this.refreshSnapshot();
      // In form mode the status line belongs to the form; in the browser it says the tool count again.
      void this.refreshTools(this.mode === 'browse');
    });
  }
  close(): void {
    this.unwatchConnections();
    this.unwatchConnections = () => {};
    this.active = false;
    this.mode = 'browse';
    // A refresh still in flight is retired: it must not publish into a closed
    // modal, and nothing else would ever clear the spinner it started.
    this.refreshGeneration += 1;
    this.loadingTools = false;
  }
  requestReload(): void | Promise<void> {
    return this.reloadRuntime();
  }
  get projectPath(): string {
    return this.snapshot.projectPath;
  }
  get servers(): readonly McpWorkspaceServerRow[] {
    return this.snapshot.servers;
  }
  get visibleRows(): readonly McpWorkspaceRow[] {
    const q = this.query.trim().toLowerCase();
    if (!q) return this.rows;
    return this.rows.filter((row) =>
      row.type === 'server'
        ? [row.server.name, row.server.role, row.server.source].some((v) => v.toLowerCase().includes(q))
        : row.label.toLowerCase().includes(q),
    );
  }
  setQuery(query: string): void {
    this.query = query;
    this.selectedIndex = 0;
    this.rememberSelectedServer();
  }
  get selectedRow(): McpWorkspaceRow | null {
    return this.visibleRows[this.selectedIndex] ?? null;
  }
  get selectedServer(): McpWorkspaceServerRow | null {
    const row = this.selectedRow;
    return row?.type === 'server' ? row.server : null;
  }
  private rememberSelectedServer(): void {
    const row = this.visibleRows[this.selectedIndex];
    if (row?.type === 'server') {
      this.lastSelectedServerName = row.server.name;
    }
  }
  protected resolveOAuthTargetServer(): McpWorkspaceServerRow | null {
    if (this.lastSelectedServerName) {
      const remembered = this.snapshot.servers.find((s) => s.name === this.lastSelectedServerName && s.isRemoteHttp);
      if (remembered) return remembered;
    }
    return this.snapshot.servers.find((s) => s.oauthRequired)
      ?? this.snapshot.servers.find((s) => s.isRemoteHttp)
      ?? null;
  }
  protected resolveDriftedTargetServer(): McpWorkspaceServerRow | null {
    if (this.lastSelectedServerName) {
      const remembered = this.snapshot.servers.find(
        (s) => s.name === this.lastSelectedServerName && (s.driftedToolCount ?? 0) > 0,
      );
      if (remembered) return remembered;
    }
    return this.snapshot.servers.find((s) => (s.driftedToolCount ?? 0) > 0) ?? null;
  }
  protected buildContextualActionRows(): readonly McpWorkspaceActionRow[] {
    const actions: McpWorkspaceActionRow[] = [];
    const oauthTarget = this.resolveOAuthTargetServer();
    if (oauthTarget) {
      actions.push({
        type: 'action',
        id: 'oauth-sign-in',
        serverName: oauthTarget.name,
        label: 'Sign in (OAuth)',
        detail: oauthTarget.oauthRequired
          ? `Sign in via OAuth 2.1 for "${oauthTarget.name}"${oauthTarget.oauthIssuer ? ` (${oauthTarget.oauthIssuer})` : ''} and reconnect.`
          : `Run OAuth 2.1 browser sign-in for remote server "${oauthTarget.name}" (or press Ctrl+O while a remote server is selected).`,
      });
    }
    const driftedTarget = this.resolveDriftedTargetServer();
    if (driftedTarget) {
      const names = driftedTarget.driftedTools?.join(', ') ?? `${driftedTarget.driftedToolCount ?? 0} tool(s)`;
      actions.push({
        type: 'action',
        id: 'repin-tools',
        serverName: driftedTarget.name,
        label: 'Approve updated tools',
        detail: `Approve changed tool schemas for "${driftedTarget.name}" (${names}) and resume calls (or press Ctrl+P while selected).`,
      });
    }
    return actions;
  }
  refreshSnapshot(): void {
    if (!this.context) return;
    const roots = this.ports.paths(this.context);
    const api = this.ports.api(this.context);
    const effectiveConfig = api.getEffectiveConfig(roots);
    const runtimeServers = api.listServerSecurity();
    const projectPath =
      effectiveConfig.locations.find((location) => location.scope === 'project' && location.writable)?.path ??
      `${roots.workingDirectory}/.goodvibes/mcp.json`;
    const globalPath =
      effectiveConfig.locations.find((location) => location.scope === 'global' && location.writable)?.path ??
      `${roots.homeDirectory}/.config/mcp/mcp.json`;
    const oauthDiscovery = api.getServerOAuthDiscovery
      ? (serverName: string) => api.getServerOAuthDiscovery!(serverName)
      : undefined;
    this.snapshot = {
      projectPath,
      globalPath,
      effectiveConfig,
      servers: mergeServers(effectiveConfig, runtimeServers, oauthDiscovery),
    };
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.visibleRows.length - 1));
    this.rememberSelectedServer();
  }
  moveSelection(delta: number): void {
    const total = this.mode === 'form' ? this.formFields.length : this.visibleRows.length;
    if (total <= 0) return;
    if (this.mode === 'form') {
      this.formIndex = Math.max(0, Math.min(total - 1, this.formIndex + delta));
      return;
    }
    this.selectedIndex = Math.max(0, Math.min(total - 1, this.selectedIndex + delta));
    this.rememberSelectedServer();
  }
  adjustFormEnum(direction: 1 | -1): void {
    const field = this.formFields[this.formIndex];
    if (!field) return;
    if (field.id === 'role') {
      this.form.role = nextEnumValue(MCP_ROLES, this.form.role, direction);
    } else if (field.id === 'scope') {
      this.form.scope = nextEnumValue(['project', 'global'] as const, this.form.scope, direction);
    } else if (field.id === 'trustMode') {
      this.form.trustMode = nextEnumValue(MCP_FORM_TRUST_MODES, this.form.trustMode, direction);
      this.form.trustTouched = true;
    }
  }
  appendFormText(text: string): void {
    const field = this.formFields[this.formIndex];
    if (!field) return;
    if (field.id === 'confirm') {
      if ('confirm' in this.form && typeof this.form.confirm === 'string') this.form.confirm += text;
    } else if (isTextField(field.id)) this.form[field.id] += text;
  }
  clearFormText(): void {
    const field = this.formFields[this.formIndex];
    if (!field) return;
    if (field.id === 'confirm') {
      if ('confirm' in this.form && typeof this.form.confirm === 'string') this.form.confirm = '';
    } else if (isTextField(field.id)) this.form[field.id] = '';
  }
  backspaceFormText(): void {
    const field = this.formFields[this.formIndex];
    if (!field) return;
    if (field.id === 'confirm') {
      if ('confirm' in this.form && typeof this.form.confirm === 'string') this.form.confirm = this.form.confirm.slice(0, -1);
    } else if (isTextField(field.id)) this.form[field.id] = this.form[field.id].slice(0, -1);
  }
  reopen(): void {
    this.active = true;
    if (this.context) {
      this.refreshSnapshot();
      this.watchConnections(this.context);
    }
  }
  async refreshTools(updateStatus = true): Promise<void> {
    if (!this.context) return;
    const generation = ++this.refreshGeneration;
    const live = (): boolean => generation === this.refreshGeneration;
    this.loadingTools = true;
    this.lastError = null;
    try {
      const api = this.ports.api(this.context);
      const tools = await api.listAllTools();
      // Only the latest refresh owns the result: an older one that finished
      // late would overwrite fresher tools, and one that outlived close() or a
      // newer refresh has nothing left to report.
      if (!live()) return;
      this.tools = tools;
      if (updateStatus) this.publishStatus(`Tool list refreshed: ${this.tools.length} tool(s) available.`);
    } catch (error) {
      if (!live()) return;
      this.lastError = summarizeError(error);
      this.publishStatus(`Tool refresh failed: ${this.lastError}`, 'error');
    } finally {
      if (live()) {
        this.loadingTools = false;
        this.context && this.ports.requestRender(this.context);
      }
    }
  }
  async signInServerOAuth(serverName?: string): Promise<void> {
    if (!this.context) return;
    const target = serverName
      ? this.snapshot.servers.find((server) => server.name === serverName) ?? null
      : this.resolveOAuthTargetServer();
    if (!target) {
      this.publishStatus('Select an HTTP/SSE MCP server to sign in with OAuth.', 'warning');
      this.ports.requestRender(this.context);
      return;
    }
    if (!target.isRemoteHttp) {
      this.publishStatus(`MCP server "${target.name}" uses stdio and does not support OAuth sign-in.`, 'warning');
      this.ports.requestRender(this.context);
      return;
    }
    const api = this.ports.api(this.context);
    if (!api.authenticateServerOAuth) {
      this.publishStatus(`OAuth sign-in is not available for "${target.name}" in this runtime.`, 'warning');
      this.ports.requestRender(this.context);
      return;
    }
    this.lastError = null;
    this.publishStatus(`Starting OAuth sign-in for "${target.name}"...`);
    this.ports.requestRender(this.context);
    const configured = this.snapshot.effectiveConfig.servers.find((entry) => entry.server.name === target.name)?.server;
    try {
      const result = await api.authenticateServerOAuth(target.name, {
        ...(configured?.url ? { serverUrl: configured.url } : {}),
        ...(configured?.clientMetadataUrl ? { clientMetadataUrl: configured.clientMetadataUrl } : {}),
        onAuthorizationUrl: (authorizationUrl) => {
          if (!this.context) return;
          this.publishStatus(`Open in browser to sign in to "${target.name}": ${authorizationUrl}`);
          this.ports.requestRender(this.context);
        },
      });
      if (!this.context) return;
      this.refreshSnapshot();
      this.publishStatus(
        result.connected
          ? `Signed in to "${result.serverName}" (${result.issuer}) and reconnected.`
          : `Signed in to "${result.serverName}" (${result.issuer}); tokens saved. Reload to connect.`,
        result.connected ? 'info' : 'warning',
      );
      if (this.active) void this.refreshTools(false);
    } catch (error) {
      this.lastError = summarizeError(error);
      this.publishStatus(`OAuth sign-in failed for "${target.name}": ${this.lastError}`, 'error');
    } finally {
      if (this.context) this.ports.requestRender(this.context);
    }
  }
  async approveDriftedTools(serverName?: string): Promise<void> {
    if (!this.context) return;
    const target = serverName
      ? this.snapshot.servers.find((server) => server.name === serverName) ?? null
      : this.resolveDriftedTargetServer();
    if (!target) {
      this.publishStatus('No MCP server currently has drifted tools waiting for approval.', 'warning');
      this.ports.requestRender(this.context);
      return;
    }
    if (!target.driftedToolCount || target.driftedToolCount <= 0) {
      this.publishStatus(`MCP server "${target.name}" has no drifted tools to approve.`, 'info');
      this.ports.requestRender(this.context);
      return;
    }
    const api = this.ports.api(this.context);
    if (!api.repinServerTools) {
      this.publishStatus(`Tool schema re-pinning is not available for "${target.name}" in this runtime.`, 'warning');
      this.ports.requestRender(this.context);
      return;
    }
    this.lastError = null;
    this.publishStatus(`Approving updated tool definitions for "${target.name}"...`);
    this.ports.requestRender(this.context);
    try {
      const pins = await api.repinServerTools(target.name);
      if (!this.context) return;
      const pinnedCount = Object.keys(pins.tools).length;
      this.refreshSnapshot();
      this.publishStatus(
        `Approved updated tool schemas for "${target.name}" (${pinnedCount} tool(s) pinned).`,
        'info',
      );
      if (this.active) void this.refreshTools(false);
    } catch (error) {
      this.lastError = summarizeError(error);
      this.publishStatus(`Could not approve tools for "${target.name}": ${this.lastError}`, 'error');
    } finally {
      if (this.context) this.ports.requestRender(this.context);
    }
  }
  abstract saveForm(): Promise<void>;
  abstract confirmDelete(): Promise<void>;
  cancelForm(): void {
    this.mode = 'browse';
    this.editingServerName = null;
    this.publishStatus('Returned to MCP server browser.');
  }
  async activateSelected(): Promise<void> {
    if (this.mode === 'form') {
      const field = this.formFields[this.formIndex];
      if (field?.id === 'save') await this.saveForm();
      else if (field?.id === 'cancel') this.cancelForm();
      return;
    }
    if (this.mode === 'delete-confirm') {
      await this.confirmDelete();
      return;
    }
    if (this.mode === 'reload-confirm') {
      this.mode = 'browse';
      await this.reloadRuntime();
      return;
    }
    const row = this.selectedRow;
    if (!row) return;
    if (row.type === 'server') {
      this.openEditForm(row.server.name);
      return;
    }
    if (row.id === 'add') this.openAddForm();
    else if (row.id === 'reload') await this.requestReload();
    else if (row.id === 'refresh-tools') await this.refreshTools();
    else if (row.id === 'oauth-sign-in') await this.signInServerOAuth(row.serverName);
    else if (row.id === 'repin-tools') await this.approveDriftedTools(row.serverName);
    else if (row.id === 'config') {
      this.publishStatus(
        [
          `Project config: ${this.snapshot.projectPath}`,
          `Global config: ${this.snapshot.globalPath}`,
          `Scanned: ${this.snapshot.effectiveConfig.locations.map((location) => `${location.kind}:${location.writable ? 'writable' : 'read-only'}`).join(', ')}`,
        ].join(' '),
      );
    }
  }
}

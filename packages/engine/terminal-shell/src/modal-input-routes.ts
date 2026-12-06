/** Shared keyboard mechanics over host-owned picker/control ports. */
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { InputToken } from '@goodvibes/engine/platform/platform/core';
import type { SelectionResult, SelectionAction } from './selection-modal.js';
import { isTextBackspace } from './delete-key-policy.js';
import { resolveAndValidatePath, logger } from '@goodvibes/engine/platform/platform/utils';
/** Largest image either attach path (the file picker or /image) will read into memory. */
export const MAX_IMAGE_ATTACH_BYTES = 20 * 1024 * 1024;
class ImageTooLargeError extends Error {}
interface PickerCommandContext {
    readonly jumpToBookmark?: ((key: string) => void) | undefined;
    readonly workspace: {
        readonly shellPaths?: {
            readonly workingDirectory: string;
        } | null | undefined;
    };
    readonly platform: {
        readonly configManager: {
            getWorkingDirectory(): string;
        };
    };
}
type SelectionRouteState = {
    selectionModal: {
        active: boolean;
        query: string;
        allowSearch: boolean;
        customActions: Map<string, SelectionAction>;
        selectedIndex: number;
        /** The rows shown, in order; a picker without search answers a row numbered "N. " to its number. */
        readonly filteredItems?: readonly { readonly label: string }[] | undefined;
        getSelected: () => SelectionResult['item'] | null | undefined;
        setQuery: (query: string) => void;
        moveUp: () => void;
        moveDown: () => void;
        scrollContext?: (delta: number) => void;
        close: () => void;
        /** True for typing that belongs to the composer while an unprompted question is not yet addressed. */
        takesTyping?: (token: InputToken) => boolean;
    };
    selectionCallback: ((result: SelectionResult | null) => void) | null;
    getSelectionCallback?: (() => ((result: SelectionResult | null) => void) | null) | undefined;
    setSelectionCallback?: ((callback: ((result: SelectionResult | null) => void) | null) => void) | undefined;
    requestRender: () => void;
    handleEscape: () => void;
};
export function handleSelectionModalToken(state: SelectionRouteState, token: InputToken): boolean {
    if (!state.selectionModal.active)
        return false;
    // A question that opened by itself while the person was typing: the typing goes on into the composer.
    if (state.selectionModal.takesTyping?.(token))
        return false;
    const getPrimaryAction = (selected: NonNullable<ReturnType<typeof state.selectionModal.getSelected>> | null | undefined): SelectionAction | null => {
        if (selected?.primaryAction)
            return selected.primaryAction;
        const enterAction = state.selectionModal.customActions.get('enter');
        return enterAction ?? null;
    };
    const getSpaceAction = (selected: NonNullable<ReturnType<typeof state.selectionModal.getSelected>> | null | undefined): SelectionAction | null => {
        if (selected?.primaryAction === 'toggle')
            return 'toggle';
        const direct = state.selectionModal.customActions.get(' ');
        if (direct)
            return direct;
        const enterAction = getPrimaryAction(selected);
        if (enterAction === 'toggle')
            return enterAction;
        return null;
    };
    const dispatchSelectionAction = (action: SelectionAction, selected: NonNullable<ReturnType<typeof state.selectionModal.getSelected>>, step?: number | undefined): void => {
        if (action === 'toggle' || action === 'increment' || action === 'decrement') {
            state.selectionCallback?.({ item: selected, action, ...(step === undefined ? {} : { step }) });
            return;
        }
        const cb = state.selectionCallback;
        state.selectionCallback = null;
        state.setSelectionCallback?.(null);
        state.selectionModal.close();
        cb?.({ item: selected, action, ...(step === undefined ? {} : { step }) });
        state.selectionCallback = state.getSelectionCallback?.() ?? state.selectionCallback;
    };
    const getAdjustmentStep = (selected: NonNullable<ReturnType<typeof state.selectionModal.getSelected>> | null | undefined, shift: boolean): number => {
        const baseStep = selected?.adjustStep ?? 1;
        return shift ? baseStep * 10 : baseStep;
    };
    const fireClaimedKey = (key: string): boolean => {
        const action = state.selectionModal.customActions.get(key);
        if (!action)
            return false;
        const selected = state.selectionModal.getSelected();
        if (selected)
            dispatchSelectionAction(action, selected);
        return true;
    };
    const fireSpace = (): void => {
        const selected = state.selectionModal.getSelected();
        const action = getSpaceAction(selected);
        if (action && selected && state.selectionCallback) {
            state.selectionCallback({ item: selected, action });
        }
    };
    // One meaning per key. In a picker with search, every letter types into the
    // search row; the picker's actions fire only from keys that are not text:
    // Ctrl+<letter> for the letter it claims, and Delete for its delete action.
    // A picker without search has no text to type, so its letters are actions.
    if (token.type === 'text') {
        const single = [...token.value].length === 1;
        if (single && token.value === ' ' && state.selectionModal.query.length === 0 && getSpaceAction(state.selectionModal.getSelected())) {
            fireSpace();
        }
        else if (state.selectionModal.allowSearch) {
            state.selectionModal.setQuery(state.selectionModal.query + token.value);
        }
        else if (single && state.selectionModal.customActions.has(token.value)) {
            fireClaimedKey(token.value);
        }
        else if (single && /^[1-9]$/.test(token.value)) {
            // A list that shows numbers answers to them: the row numbered so is chosen.
            const at = state.selectionModal.filteredItems?.findIndex((item) => item.label.startsWith(`${token.value}. `)) ?? -1;
            if (at >= 0) {
                state.selectionModal.selectedIndex = at;
                const selected = state.selectionModal.getSelected();
                if (selected) dispatchSelectionAction(getPrimaryAction(selected) ?? 'select', selected);
            }
        }
        else if (single && token.value === ' ') {
            fireSpace();
        }
    }
    else if (token.type === 'key') {
        if (token.logicalName === 'escape') {
            // ONE Escape always closes the modal, whatever the query holds. Clearing
            // the query is Backspace's job, not Esc's.
            state.handleEscape();
            return true;
        }
        if (token.logicalName === 'enter') {
            const selected = state.selectionModal.getSelected();
            if (selected) {
                dispatchSelectionAction(getPrimaryAction(selected) ?? 'select', selected);
            }
        }
        else if (token.logicalName === 'space') {
            fireSpace();
        }
        else if (token.logicalName === 'up') {
            state.selectionModal.moveUp();
        }
        else if (token.logicalName === 'down') {
            state.selectionModal.moveDown();
        }
        else if (token.logicalName === 'pageup' || token.logicalName === 'pagedown') {
            state.selectionModal.scrollContext?.(token.logicalName === 'pageup' ? -1 : 1);
        }
        else if (token.logicalName === 'left' || token.logicalName === 'right') {
            const selected = state.selectionModal.getSelected();
            if (selected?.adjustable) {
                dispatchSelectionAction(token.logicalName === 'right' ? 'increment' : 'decrement', selected, getAdjustmentStep(selected, token.shift));
            }
        }
        else if (token.logicalName === 'delete') {
            // Search filters are end-anchored with no cursor, so forward-delete
            // edits nothing; Delete is the picker's delete action when it has one.
            const deleteKey = [...state.selectionModal.customActions].find(([, action]) => action === 'delete')?.[0];
            if (deleteKey !== undefined)
                fireClaimedKey(deleteKey);
        }
        else if (isTextBackspace(token.logicalName ?? '')) {
            if (state.selectionModal.allowSearch && state.selectionModal.query.length > 0) {
                state.selectionModal.setQuery(state.selectionModal.query.slice(0, -1));
            }
        }
        else if ((token.ctrl || token.meta) && token.logicalName && [...token.logicalName].length === 1) {
            // Ctrl+<letter> fires the letter's action whatever the query holds; it is never typed.
            fireClaimedKey(token.logicalName.toLowerCase());
        }
    }
    state.requestRender();
    return true;
}
type BookmarkRouteState = {
    bookmarkModal: {
        active: boolean;
        entries: Array<unknown>;
        query: string;
        setQuery: (query: string) => void;
        moveUp: () => void;
        moveDown: () => void;
        getSelected: () => {
            key: string;
        } | null;
        close: () => void;
        removeSelected: () => void;
        openSelectedFile: () => void;
    };
    commandContext?: Pick<PickerCommandContext, 'jumpToBookmark'> | undefined;
    requestRender: () => void;
    handleEscape: () => void;
};
/**
 * Bookmarks: every letter types into the search row. Delete removes the
 * selected bookmark and Ctrl+O opens its saved file. Backspace edits the
 * query; Esc closes.
 */
export function handleBookmarkModalToken(state: BookmarkRouteState, token: InputToken): boolean {
    if (!state.bookmarkModal.active)
        return false;
    const modal = state.bookmarkModal;
    const remove = (): void => {
        modal.removeSelected();
        if (modal.entries.length === 0)
            modal.close();
    };
    if (token.type === 'key') {
        if (token.logicalName === 'escape') {
            state.handleEscape();
            return true;
        }
        if (token.logicalName === 'up')
            modal.moveUp();
        else if (token.logicalName === 'down')
            modal.moveDown();
        else if (token.logicalName === 'enter') {
            const entry = modal.getSelected();
            if (entry)
                state.commandContext?.jumpToBookmark?.(entry.key);
            modal.close();
        }
        else if (token.logicalName === 'delete')
            remove();
        else if (isTextBackspace(token.logicalName ?? '')) {
            if (modal.query.length > 0)
                modal.setQuery(modal.query.slice(0, -1));
        }
        else if ((token.ctrl || token.meta) && token.logicalName?.toLowerCase() === 'o')
            modal.openSelectedFile();
    }
    else if (token.type === 'text') {
        modal.setQuery(modal.query + token.value);
    }
    state.requestRender();
    return true;
}
type FilePickerRouteState = {
    filePicker: {
        active: boolean;
        query: string;
        searchFocused: boolean;
        insertPos: number;
        injectMode: boolean;
        close: () => void;
        setQuery: (query: string) => void;
        focusSearch: () => void;
        blurSearch: () => void;
        getSelected: () => string | null;
        selectedIndex: number;
        moveUp: () => void;
        moveDown: () => void;
    };
    prompt: string;
    cursorPos: number;
    commandContext?: PickerCommandContext | undefined;
    imageRegistry: Map<string, {
        data: string;
        mediaType: string;
    }>;
    nextImageId: number;
    requestRender: () => void;
    handleEscape: () => void;
    saveUndoState: () => void;
    ensureInputCursorVisible: () => void;
    formatFileSize: (bytes: number) => string;
    mediaTypeFromExt: (ext: string) => string;
    imageExtensions: string[];
};
export function handleFilePickerToken(state: FilePickerRouteState, token: InputToken): boolean {
    if (!state.filePicker.active)
        return false;
    // The query is always live: typing filters, arrows move, Esc closes.
    if (token.type === 'text') {
        if (token.value === ' ' && state.filePicker.query === '') {
            state.filePicker.close();
        }
        else {
            state.filePicker.focusSearch();
            state.filePicker.setQuery(state.filePicker.query + token.value);
        }
    }
    else if (token.type === 'key') {
        if (token.logicalName === 'escape') {
            state.handleEscape();
            return true;
        }
        else if (token.logicalName === 'enter') {
            const selected = state.filePicker.getSelected();
            if (selected) {
                state.saveUndoState();
                const atPos = state.filePicker.insertPos;
                const injectMode = state.filePicker.injectMode;
                const prefixLen = injectMode ? 2 : 1;
                const queryLen = state.filePicker.query.length + prefixLen;
                const ext = selected.slice(selected.lastIndexOf('.'));
                if (!injectMode && state.imageExtensions.some(e => e === ext.toLowerCase())) {
                    try {
                        const projectRoot = state.commandContext?.workspace.shellPaths?.workingDirectory
                            ?? state.commandContext?.platform.configManager.getWorkingDirectory();
                        if (!projectRoot) {
                            throw new Error('working directory is unavailable');
                        }
                        const resolvedPath = resolveAndValidatePath(selected, projectRoot);
                        let data: Buffer;
                        let fd: number | undefined;
                        try {
                            fd = openSync(resolvedPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
                            const st = fstatSync(fd);
                            if (!st.isFile()) {
                                throw new Error('selected image is not a regular file');
                            }
                            if (st.size > MAX_IMAGE_ATTACH_BYTES) {
                                throw new ImageTooLargeError(`image is larger than ${MAX_IMAGE_ATTACH_BYTES} bytes`);
                            }
                            data = readFileSync(fd);
                        } finally {
                            if (fd !== undefined) {
                                try { closeSync(fd); } catch { /* ignore */ }
                            }
                        }
                        const base64 = data.toString('base64');
                        const mediaType = state.mediaTypeFromExt(ext);
                        const filename = selected.split('/').pop() ?? selected;
                        const id = `img${state.nextImageId++}`;
                        state.imageRegistry.set(id, { data: base64, mediaType });
                        const marker = `[IMAGE: ${id}, ${filename}, ${state.formatFileSize(data.length)}]`;
                        state.prompt = state.prompt.slice(0, atPos) + marker + ' ' + state.prompt.slice(atPos + queryLen);
                        state.cursorPos = atPos + marker.length + 1;
                    }
                    catch (err) {
                        logger.debug('file-picker: could not read image file', { err });
                        // An oversize image is inserted as plain text: an @ reference would be read in full by the prompt expander.
                        const prefix = err instanceof ImageTooLargeError ? '' : '@';
                        state.prompt = state.prompt.slice(0, atPos) + prefix + selected + ' ' + state.prompt.slice(atPos + queryLen);
                        state.cursorPos = atPos + prefix.length + selected.length + 1;
                    }
                }
                else if (injectMode) {
                    const marker = `!@${selected}`;
                    state.prompt = state.prompt.slice(0, atPos) + marker + ' ' + state.prompt.slice(atPos + queryLen);
                    state.cursorPos = atPos + marker.length + 1;
                }
                else {
                    state.prompt = state.prompt.slice(0, atPos) + '@' + selected + ' ' + state.prompt.slice(atPos + queryLen);
                    state.cursorPos = atPos + selected.length + 2;
                }
                state.ensureInputCursorVisible();
            }
            state.filePicker.close();
        }
        else if (token.logicalName === 'up') {
            state.filePicker.moveUp();
        }
        else if (token.logicalName === 'down') {
            state.filePicker.moveDown();
        }
        else if (token.logicalName === 'backspace') {
            if (state.filePicker.query.length > 0) {
                state.filePicker.setQuery(state.filePicker.query.slice(0, -1));
            }
            else {
                const removeCount = state.filePicker.injectMode ? 2 : 1;
                if (state.cursorPos >= removeCount) {
                    state.prompt = state.prompt.slice(0, state.cursorPos - removeCount) + state.prompt.slice(state.cursorPos);
                    state.cursorPos -= removeCount;
                }
                state.filePicker.close();
            }
        }
    }
    state.requestRender();
    return true;
}
type BlockActionsRouteState<Action extends string> = {
    blockActionsMenu: {
        active: boolean;
        moveUp: () => void;
        moveDown: () => void;
        getSelected: () => {
            id: Action;
        } | null;
        close: () => void;
        getActionForKey: (key: string) => {
            id: Action;
        } | null;
    };
    executeBlockAction: (id: Action) => void;
    requestRender: () => void;
    handleEscape: () => void;
};
export function handleBlockActionsToken<Action extends string>(state: BlockActionsRouteState<Action>, token: InputToken): boolean {
    if (!state.blockActionsMenu.active)
        return false;
    if (token.type === 'key') {
        if (token.logicalName === 'escape') {
            state.handleEscape();
            return true;
        }
        if (token.logicalName === 'up')
            state.blockActionsMenu.moveUp();
        else if (token.logicalName === 'down')
            state.blockActionsMenu.moveDown();
        else if (token.logicalName === 'enter') {
            const action = state.blockActionsMenu.getSelected();
            state.blockActionsMenu.close();
            if (action)
                state.executeBlockAction(action.id);
        }
        else if (token.logicalName === 'tab') {
            const action = state.blockActionsMenu.getActionForKey('Tab');
            state.blockActionsMenu.close();
            if (action)
                state.executeBlockAction(action.id);
        }
    }
    else if (token.type === 'text') {
        const action = state.blockActionsMenu.getActionForKey(token.value);
        state.blockActionsMenu.close();
        if (action)
            state.executeBlockAction(action.id);
    }
    state.requestRender();
    return true;
}
export type EscapeOnlyModalRouteState = {
    active: boolean;
    requestRender: () => void;
    handleEscape: () => void;
    /** Optional scrolling for read-only modals: ↑ passes +1 (back), ↓ passes -1. */
    scroll?: ((delta: number) => void) | undefined;
};
export function handleEscapeOnlyModalToken(state: EscapeOnlyModalRouteState, token: InputToken): boolean {
    if (!state.active)
        return false;
    if (token.type === 'key' && token.logicalName === 'escape') {
        state.handleEscape();
        return true;
    }
    if (token.type === 'key' && state.scroll) {
        if (token.logicalName === 'up')
            state.scroll(1);
        else if (token.logicalName === 'down')
            state.scroll(-1);
        else if (token.logicalName === 'pageup')
            state.scroll(10);
        else if (token.logicalName === 'pagedown')
            state.scroll(-10);
    }
    state.requestRender();
    return true;
}
export type ModalTokenSnapshot = {
    selectionCallback: ((result: SelectionResult | null) => void) | null;
    getSelectionCallback?: (() => ((result: SelectionResult | null) => void) | null) | undefined;
    prompt: string;
    cursorPos: number;
    nextImageId: number;
};
export function withModalState(state: ModalTokenSnapshot, handled: boolean, overrides: Partial<{
    selectionCallback: ((result: SelectionResult | null) => void) | null;
    prompt: string;
    cursorPos: number;
    nextImageId: number;
}> = {}) {
    return {
        handled,
        // Opening or closing a nested picker can replace this callback during
        // routing. Write back its live owner, including an explicit clear.
        selectionCallback: overrides.selectionCallback !== undefined ? overrides.selectionCallback
            : state.getSelectionCallback ? state.getSelectionCallback() : state.selectionCallback,
        prompt: overrides.prompt ?? state.prompt,
        cursorPos: overrides.cursorPos ?? state.cursorPos,
        nextImageId: overrides.nextImageId ?? state.nextImageId,
    };
}

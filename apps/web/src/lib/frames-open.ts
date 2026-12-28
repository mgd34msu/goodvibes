import { createContext } from 'react';

/** Whether the pages of plugins and MCP servers may be there. They end with the side panel, whose other contents stay while it is closed. */
export const FramesOpen = createContext(true);

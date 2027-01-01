export interface AppImage {
  /** The file itself, wherever the user has put it. */
  readonly file: string;
}

const NAME = 'GOODVIBES_APPIMAGE';
const file = process.env[NAME];
// The programs that the service starts are not in it.
delete process.env[NAME];

/** The AppImage of the desktop app that this service came in. The app starts it in the user's own environment and says where the AppImage is. */
export const OWN_APPIMAGE: AppImage | undefined = file ? { file } : undefined;

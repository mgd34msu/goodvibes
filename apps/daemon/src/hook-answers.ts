/** A message as the hooks before a reply leave it. One they make empty stays as it was. */
export function messageAfterHooks(
  answer: { readonly updatedInput?: Readonly<Record<string, unknown>> | undefined } | undefined,
  message: string,
): string {
  const changed = answer?.updatedInput?.['prompt'];
  return typeof changed === 'string' && changed.trim() ? changed : message;
}

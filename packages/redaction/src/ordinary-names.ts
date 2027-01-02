/** Names of users on a computer that are everyday words as well. In a sentence such a word doesn't tell who the owner is. */
const ORDINARY_NAMES: ReadonlySet<string> = new Set([
  // What an account is for, or what it belongs to
  'account admin administrator agent alpine android api app apple arch assistant backup bot box build builder ci claude client cloud code codex coder',
  'computer container core data debian deck default demo deploy desktop dev developer docker family fedora gamer games gemini git goodvibes guest home',
  'host kids lab laptop linux local mac machine main manager master media me my nix node office ops owner pc pi player postgres private public remote',
  'root runner sandbox school server service shop site staff station steam student studio super support system teacher team temp test tester testing tmp',
  'ubuntu user users vagrant web windows work worker workspace workstation',
  // Names of people
  'amber angel april art ash august autumn bill blue bond boy buddy bush captain case chance chase chip christian clay cliff cook crystal dad dash dawn',
  'dean destiny doc don dot drew echo faith flip forest foster fox frank gene grace grant guy hope hunter jack jasmine jet joy june justice king kit lane',
  'mark max may melody mercy miles mint mom noble norm olive page paris pat patience pearl penny pepper phoenix price ray red rich river rob robin rock',
  'rod roman rose ruby sage scout sharp skip sky snow spike star stone storm sue summer sunny trip van violet ward west will win winter wolf wood young',
].flatMap((names) => names.split(' ')));

export const isOrdinaryName = (name: string): boolean => ORDINARY_NAMES.has(name.toLowerCase());

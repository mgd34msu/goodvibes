const listed = (lines: readonly string[]): ReadonlySet<string> => new Set(lines.flatMap((names) => names.split(' ')));

/** Names of users on a computer that are everyday words as well. In a sentence such a word doesn't tell who the owner is. */
const ORDINARY_NAMES = listed([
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
]);

/** More names that are words too. Written small, such a word is hidden only when the user of the computer is called that. */
const MORE_NAMES_OF_PEOPLE = listed([
  'ace archer baker ball basil bay bell bird bishop black blaze brook brown buck bud butler carol cash cherry cookie cross daisy dale day dolly dove duke',
  'earl ember field fisher flint ford frost gale ginger glen gold gray green grey hall harmony harry haven hazel heath heather hill holly honor house iris',
  'ivy jade jay jewel junior kitty knight lake lance lily link little lock long love lucky major mason misty moon moss nick north ocean opal pace park peg',
  'pierce piper porter prince princess rain randy ranger raven reed royal rush rusty saint sandy shade silver singer small sterling stormy strong swift tab',
  'trace true turner victor wade walker wall white wise woods',
  // In German, French, Spanish, Italian, Portuguese and Dutch
  'bauer ernst falk heide jung klein koch kurz lang mai roos stein',
  'aurore blanche claire constant france marguerite parfait pierre violette',
  'bella bianca blanca clara consuelo dolores flor franco luce luz mar marina mercedes paz pia pilar rosa santo serena sol stella vera viola victoria',
]);

/** Whether the name of a user on a computer says nothing about who that is. */
export const isOrdinaryName = (name: string): boolean => ORDINARY_NAMES.has(name.toLowerCase());

/** Whether the name of a person is an everyday word as well. */
export const isNameAndWord = (name: string): boolean => isOrdinaryName(name) || MORE_NAMES_OF_PEOPLE.has(name.toLowerCase());

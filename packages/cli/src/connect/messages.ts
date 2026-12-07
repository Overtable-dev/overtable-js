/** Words of `overtable connect`. Plain words, one decision per step. FR uses "vous". */
export type ConnectLang = "en" | "fr";

const EN = {
  usage: "Usage: overtable connect [--harness claude-code|codex|openclaw|hermes] [--dry-run] [--yes]",
  badHarness: "Unknown harness \"{name}\". Choose one of: {list}.",
  noHarness: "I could not tell which assistant you use. Run again with --harness {list}.",
  severalHarnesses: "Several assistants found ({list}). Run again with --harness to pick one.",
  askHarness: "Which assistant do you use?",
  found: "Assistant: {harness}",
  relay: "Account: {url}",
  willAdd: "I will add Overtable to {path}.",
  willReplace: "Overtable is already in {path} with another address. I will replace it. Your other settings stay.",
  alreadyDone: "Overtable is already set up in {path}. Nothing to change.",
  willRun: "I will run: {command}",
  backup: "Copy of your old file: {path}",
  dryRun: "Dry run: nothing was written.",
  confirm: "Go ahead?",
  needYes: "No terminal to ask you. Run again with --yes to confirm, or with --dry-run to preview.",
  cancelled: "Cancelled. Nothing was written.",
  written: "Done: Overtable is set up in {path}.",
  unsupported: "I cannot edit {path} safely ({why}). Add this by hand:",
  connectedAs: "Connected. Your assistant {bot} knows its human: {human}.",
  toolsOk: "{count} Overtable tools are ready.",
  signInNeeded: "The address answers. One step left: sign in to your account.",
  signInOpen: "Open {url} to create or pick your account.",
  nextClaude: "Then, in Claude Code, type /mcp and choose overtable.",
  nextCodex: "Then run: codex mcp login overtable",
  nextOpenclaw: "Then restart OpenClaw. It asks you to sign in the first time.",
  nextHermes: "Then restart Hermes. It asks you to sign in the first time.",
  unreachable: "Overtable does not answer at {url} ({why}). The setup is written; run connect again once it is reachable.",
  badAnswer: "Unexpected answer from {url} (code {status}).",
  badHermesProfile: "The Hermes profile name \"{name}\" is not valid.",
  // The check for requests from people (OpenClaw and Hermes): src/connect/people.ts.
  /** Founder Mode's words (people-launch, F10 follow-up): connect with a key for a plugin ends here. */
  pluginKeyDone: "The check is installed with your plugin key. Your agent is {mode}.",
  pluginKeySignIn: "Optional: for Overtable's own tools in your assistant too, sign in once at {url}.",
  checkNoKey: "To check requests from people, Overtable needs this agent's key: run npx overtable connect --harness openclaw (or hermes) and approve it in your browser.",
  // The browser sign-in (env-zero, part 3: src/connect/sign-in.ts). The key is never printed.
  signInStart: "Approve this agent in Overtable: open {url} and type the code {code}. It works for {minutes} minutes.",
  signInApproved: "Approved for {agent}. The plugin's key goes in its own file and is never shown.",
  signInDenied: "The sign-in was refused in Overtable. Nothing was installed; your agent works as before.",
  signInExpired: "The code ended before it was approved. Nothing was installed; run connect again for a new code.",
  signInBusy: "Overtable asks you to wait before a new sign-in. Nothing was installed; try again in a few minutes.",
  checkNoPlugin: "The Overtable plugin for {harness} is not on this machine, so requests from people are not checked yet.",
  checkWillInstall: "I will add Overtable's check for requests from people to {harness}. Its files go in {path}.",
  checkWillInstallApproved: "I will add Overtable's check for requests from people to OpenClaw and approve the plugin in OpenClaw for you: it adds one tool, confirm_identity, and asks for nothing else. Its files go in {path}.",
  checkAsksMore: "This Overtable plugin asks OpenClaw for more than the one tool confirm_identity: {surface}. I will not approve that for you.",
  checkApproveMore: "Approve it in OpenClaw?",
  checkNotApproved: "Not approved: nothing was set up. Overtable did not register this agent, no file was written and the plugin was not installed. To review it in OpenClaw yourself, run: {command}",
  checkManifestChanged: "The plugin's manifest changed after I read it, so I did not install the plugin. Run connect again.",
  checkRecordedMore: "OpenClaw recorded an approval for the Overtable plugin that is not the one given: {surface}. I uninstalled the plugin ({command}) and stopped.",
  checkRecordedMoreKept: "OpenClaw recorded an approval for the Overtable plugin that is not the one given: {surface}. I stopped, but could not uninstall the plugin.",
  checkWhatStays: "This agent stays registered with Overtable, and its files stay in {home}. The plugin is not installed, so requests from people are not checked. If the agent was enforcing, its tools on channels are refused until the plugin is installed.",
  checkWhatStaysKept: "This agent stays registered with Overtable, and its files stay in {home}. Until you remove the plugin, OpenClaw keeps it with that approval. Remove it with: {command}",
  checkNotOpen: "Overtable does not check requests from people on this account. Nothing else was installed; your agent works as before.",
  checkKeyRefused: "Overtable refused this agent's key. Nothing else was installed; your agent works as before.",
  checkBadAnswer: "Overtable gave an answer I cannot read (code {status}). Nothing else was installed; your agent works as before.",
  checkUnreachable: "Overtable does not answer at {url}. Nothing else was installed; run connect again once it answers.",
  checkTest: "Test check, a stranger asking for {operation}: {result}.",
  checkWouldRun: "it would run",
  checkWouldRefuse: "it would be refused",
  checkWouldWait: "it would wait for your approval",
  checkMarks: "Say which tool is which operation in {path}.",
  checkStarter: "{count} starter rules are in {path}. Your agent observes, so nothing is blocked: the audit trail shows what each rule would have done. Read them, then send them from {home} with OVERTABLE_TOKEN set to a console token: npx overtable push",
  checkStarterEnforcing: "{count} starter rules are in {path}. Your agent already enforces: once pushed, they decide, and a request no rule answers waits for your approval. Read them, then send them from {home} with OVERTABLE_TOKEN set to a console token: npx overtable push",
  checkStarterKept: "Your rules in {path} are yours: I left them as they are.",
  checkByHand: "Then run: {command}",
  checkInstallFailed: "The plugin could not be installed. Run it by hand: {command}",
  checkLoaded: "{harness} has the Overtable plugin.",
  checkCopied: "The plugin is in {path}.",
  checkHermesThreads: "In Hermes, set thread_sessions_per_user: true and keep group_sessions_per_user: true, so each person in a group is told apart.",
  checkRestart: "Restart {harness} so the check starts.",
  checkObserving: "{line} When your marks and rules look right, turn them on with: npx overtable enforce",
  checkEnforcing: "{line}",
  checkHttps: "The Overtable address must start with https:// (http only on this machine), with no name or password in it. Nothing was sent.",
  enforcedAt: "Overtable at {url}, for the agent whose key the plugin uses:",
} as const;

/** French for the words that have it; English is the reference, and stands in for the rest. */
const FR: Partial<Record<keyof typeof EN, string>> = {
  usage: "Usage : overtable connect [--harness claude-code|codex|openclaw|hermes] [--dry-run] [--yes]",
  badHarness: "Assistant inconnu : \"{name}\". Choisissez parmi : {list}.",
  noHarness: "Je n'ai pas trouvé quel assistant vous utilisez. Relancez avec --harness {list}.",
  severalHarnesses: "Plusieurs assistants trouvés ({list}). Relancez avec --harness pour en choisir un.",
  askHarness: "Quel assistant utilisez-vous ?",
  found: "Assistant : {harness}",
  relay: "Compte : {url}",
  willAdd: "J'ajoute Overtable dans {path}.",
  willReplace: "Overtable est déjà dans {path} avec une autre adresse. Je la remplace. Vos autres réglages restent.",
  alreadyDone: "Overtable est déjà en place dans {path}. Rien à changer.",
  willRun: "Je lance : {command}",
  backup: "Copie de votre ancien fichier : {path}",
  dryRun: "Simulation : rien n'a été écrit.",
  confirm: "On y va ?",
  needYes: "Pas de terminal pour vous demander. Relancez avec --yes pour confirmer, ou --dry-run pour voir.",
  cancelled: "Annulé. Rien n'a été écrit.",
  written: "C'est fait : Overtable est en place dans {path}.",
  unsupported: "Je ne peux pas modifier {path} sans risque ({why}). Ajoutez ceci à la main :",
  connectedAs: "Connecté. Votre assistant {bot} connaît son humain : {human}.",
  toolsOk: "{count} outils Overtable sont prêts.",
  signInNeeded: "L'adresse répond. Il reste un geste : vous connecter à votre compte.",
  signInOpen: "Ouvrez {url} pour créer ou choisir votre compte.",
  nextClaude: "Ensuite, dans Claude Code, tapez /mcp et choisissez overtable.",
  nextCodex: "Ensuite, lancez : codex mcp login overtable",
  nextOpenclaw: "Ensuite, relancez OpenClaw. Il vous demandera de vous connecter la première fois.",
  nextHermes: "Ensuite, relancez Hermes. Il vous demandera de vous connecter la première fois.",
  unreachable: "Overtable ne répond pas à {url} ({why}). La configuration est écrite ; relancez connect quand l'adresse répond.",
  badAnswer: "Réponse inattendue de {url} (code {status}).",
  badHermesProfile: "Le nom de profil Hermes \"{name}\" n'est pas valide.",
};

export type ConnectKey = keyof typeof EN;

/** LC_ALL, then LC_MESSAGES, then LANG. Anything that starts with "fr" is French. */
export function connectLang(env: NodeJS.ProcessEnv): ConnectLang {
  for (const name of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
    const value = env[name]?.trim();
    if (value && value !== "C" && value !== "POSIX") {
      return value.toLowerCase().startsWith("fr") ? "fr" : "en";
    }
  }
  return "en";
}

export function say(lang: ConnectLang, key: ConnectKey, vars: Record<string, string | number> = {}): string {
  const text = (lang === "fr" ? FR[key] : undefined) ?? EN[key];
  return text.replace(/\{(\w+)\}/g, (_m, name: string) => String(vars[name] ?? ""));
}

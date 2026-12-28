/** chrome-devtools-axi's session variable: the launcher sets it to the run's own session in every worker's environment. */
export const BROWSER_SESSION_VAR = "CHROME_DEVTOOLS_AXI_SESSION";

/**
 * A run's own chrome-devtools-axi session: the one place its name is built (the launcher sets it, the reaper
 * stops its bridge with the run, the toolkit's browser-session rule names it). `flowryn-` and a 27-character
 * run id fit the tool's 1 to 64 characters of `[A-Za-z0-9._-]`.
 */
export function runBrowserSession(runId: string): string {
  return `flowryn-${runId}`;
}

/**
 * The daemon's environment for a command it runs on the user's behalf (a
 * verify step, the notify command): minus anything that would point it at
 * this Flowryn (FLOWRYN_*) or a run's browser session, make it a child of a
 * Claude session, or hand it a GitHub token (a token is only ever sent to
 * GitHub's own API host).
 */
export function scrubbedEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (key.startsWith("FLOWRYN_") || key === BROWSER_SESSION_VAR || key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_") || key === "GH_TOKEN" || key === "GITHUB_TOKEN") continue;
    env[key] = value;
  }
  return env;
}

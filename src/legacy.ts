/**
 * The first versions of this tool spoke Italian, and registries and scripts written then
 * must keep working. Every Italian word the code still understands is in this file: new
 * writes are in English, reads accept both.
 */

/** Italian command name -> current name. Accepted, not shown in the help. */
export const COMMAND_ALIASES: Record<string, string> = {
  doppioni: 'duplicates',
};

/** Italian option -> current option, per command. Accepted, not shown in the help. */
export const OPTION_ALIASES: Record<string, Record<string, string>> = {
  scan: { incrementale: 'incremental' },
  list: { senzaambiente: 'without-env', fuori: 'out-of-scope', spariti: 'gone', daverificare: 'unverified' },
  scope: { includi: 'include', escludi: 'exclude', sempre: 'pin', motivo: 'reason' },
  forget: { 'anche-le-risposte': 'with-answers' },
  hosts: {
    scopri: 'discover', aggiungi: 'add', togli: 'remove', dove: 'where', collega: 'link',
    tipo: 'kind', indirizzo: 'address', accesso: 'access',
  },
};

/** Filter of `infra_list` and of `GET /repos`: the old name of `without_env`. */
export const WITHOUT_ENV_ALIAS = 'senza_ambiente';

/** The value of `ci.provider` that says "this repo has no CI". */
export const NO_CI = 'none';

/** "none", or "nessuna" in a registry written in Italian. */
export function isNoCi(provider: string | undefined): boolean {
  const p = (provider ?? '').toLowerCase();
  return p === NO_CI || p === 'nessuna';
}

/** Values of `egress_proxy` that say "this environment goes out directly". */
export const NO_PROXY = new Set(['', 'no', 'none', 'direct', 'nessuno', 'diretto']);

/** Values of the old `runtime.host` field that say "it does not run anywhere". */
export const RUNS_NOWHERE = /not running|does not run|doesn't run|nowhere|^none$|non gira|nessun|niente|^no$|^-$/i;

/** What people wrote in Italian in place of a test command they did not have. */
export const NOT_AN_ANSWER = /^(?:da (?:definire|fare|decidere)|boh|nessun[oa]?|niente|non so|manuale?)\.?$/i;

// Hosted acceptance for Wiki Markup Importer for Confluence (`npx forge-test suite <name> [--only a,b]`):
// delivery to the Forge development environment, then the journeys in a fixed order. A failed
// delivery step stops it.

/** The guarded Forge CLI wrapper (only development without the owner's opt-in). */
export const forge = ['node', 'config/forge.mjs'];
/** The host product: doctor, prepare and install act on Confluence. */
export const product = 'confluence';
/**
 * What the hosted runs change, so other apps' runs can share the site: this app's installation,
 * its own marked fixture space, and marked pages in the administrator's personal space (WM-08).
 */
export const leaseUses = [
  'app:wiki-markup-importer',
  'confluence:wiki-markup-importer-space',
  'confluence:admin-personal-space',
];

const step = (name, command, env = {}, more = {}) => ({ name, command, env, ...more });
const prerequisite = (name, command) => step(name, command, {}, { prerequisite: true });
const forgeTest = (...args) => ['npx', 'forge-test', ...args];

const doctor = prerequisite('Confluence credentials', forgeTest('doctor'));
const deploy = prerequisite('Deploy to development', [
  ...forge,
  'deploy',
  '-e',
  'development',
  '--non-interactive',
]);
const install = prerequisite('Install or upgrade on the primary site', forgeTest('install'));
// The fixture space's roles WM-02 needs; it changes nothing once they are in place.
const roles = step(
  'Prepared fixture space roles',
  ['node', 'tests/hosted/prepare-space-roles.mjs'],
  { WIKI_SPACE_ROLES_PREPARE: '1' },
  { prerequisite: true },
);
const journeys = step('Feature journeys', forgeTest('lane', 'features'));

export const suites = {
  features: [doctor, deploy, install, roles, journeys],
  full: [doctor, deploy, install, roles, journeys],
  // Publish deploys its tagged build to development itself, then runs this.
  release: [doctor, install, roles, journeys],
};

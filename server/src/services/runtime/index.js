// The backend that runs the workspaces, chosen by WORKSPACE_RUNTIME. See
// base.js for what it has to provide.
const BACKENDS = {
  docker: () => require('./docker')
};

const name = process.env.WORKSPACE_RUNTIME || 'docker';
if (!Object.hasOwn(BACKENDS, name)) {
  throw new Error(`Unknown WORKSPACE_RUNTIME '${name}' (available: ${Object.keys(BACKENDS).join(', ')})`);
}
const Backend = BACKENDS[name]();

module.exports = new Backend();

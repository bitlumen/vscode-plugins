// Directory names also identify the artwork, workflow input and tag prefix.
function marketplaceName(plugin) {
  if (plugin === 'editlume') return 'editlume-ai';
  if (plugin === 'gitlume') return 'gitlume-scm';
  return plugin;
}

module.exports = { marketplaceName };

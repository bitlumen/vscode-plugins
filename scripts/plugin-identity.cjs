// Directory names also identify the artwork, workflow input and tag prefix.
function marketplaceName(plugin) {
  return plugin === 'gitlume' ? 'gitlume-scm' : plugin;
}

module.exports = { marketplaceName };

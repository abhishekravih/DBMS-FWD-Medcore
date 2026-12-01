const { app, ensureDbReady } = require('../server');

module.exports = async (req, res) => {
  await ensureDbReady();
  return app(req, res);
};

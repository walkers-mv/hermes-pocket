// Build-time overrides for your own builds. app.json holds the generic defaults;
// set these in your shell (or a git-ignored app/.env.local you source) and as EAS
// environment variables for cloud builds, so personal identifiers never live in git.
//
//   HERMES_APP_PACKAGE   Android applicationId (keep the same one to upgrade an installed app)
//   HERMES_APP_NAME      launcher name
//   HERMES_APP_SLUG      Expo slug (must match your EAS project's slug)
//   EXPO_OWNER           your Expo account
//   EAS_PROJECT_ID       your EAS project id (eas init prints it)
module.exports = ({ config }) => {
  const env = process.env;
  const out = { ...config, android: { ...config.android }, extra: { ...config.extra } };
  if (env.HERMES_APP_PACKAGE) out.android.package = env.HERMES_APP_PACKAGE;
  if (env.HERMES_APP_NAME) out.name = env.HERMES_APP_NAME;
  if (env.HERMES_APP_SLUG) out.slug = env.HERMES_APP_SLUG;
  if (env.EXPO_OWNER) out.owner = env.EXPO_OWNER;
  if (env.EAS_PROJECT_ID) out.extra.eas = { ...(out.extra.eas || {}), projectId: env.EAS_PROJECT_ID };
  return out;
};

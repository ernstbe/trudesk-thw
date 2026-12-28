const winston = require('../logger')

/**
 * Close the user's live connections. Clients reconnect on their own, and the
 * ones that are no longer signed in are then refused.
 */
function dropSockets (userId) {
  if (!global.io) return
  for (const socket of global.io.sockets.sockets.values()) {
    const user = socket.request && socket.request.user
    if (user && user._id && user._id.toString() === userId) socket.conn.close()
  }
}

/**
 * Sign a user out after their password changed: access tokens of the app,
 * web sessions and live connections. When people change their own password,
 * the device they are using stays signed in.
 *
 * JWTs (passkey sign-in) are not stored and run until they expire; without a
 * stored token they cannot be renewed.
 *
 * @param {string|ObjectId} userId account whose password changed
 * @param {object} [req] the request, when a signed-in user made the change
 */
async function signOutDevices (userId, req) {
  const User = require('../models/user')
  const Session = require('../models/session')
  const id = userId.toString()
  const self = !!(req && req.user && req.user._id && req.user._id.toString() === id)
  const keepToken = self ? req.headers.accesstoken || req.user._sessionToken : null

  // One atomic update instead of load + save. The version bump makes a stale
  // parallel save of the token list (lastUsedAt) fail instead of restoring it.
  await User.updateOne(
    { _id: id },
    { $pull: { accessTokens: keepToken ? { token: { $ne: keepToken } } : {} }, $inc: { __v: 1 } }
  )
  await User.updateOne({ _id: id, accessToken: { $exists: true, $ne: keepToken } }, { $unset: { accessToken: 1 } })
  await Session.destroy(id, self ? req.sessionID : undefined)

  try {
    dropSockets(id)
  } catch (err) {
    winston.warn('Closing live connections failed: ' + err.message)
  }
}

module.exports = signOutDevices

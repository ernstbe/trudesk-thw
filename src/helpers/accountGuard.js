const permissions = require('../permissions')
const settingSchema = require('../models/setting')

/**
 * accounts:create/update is enough to manage helpers, but only admins may
 * hand out roles or touch admin accounts. Otherwise anyone with that right
 * could make themselves admin.
 */
const accountGuard = {}

const idOf = role => String(role && role._id ? role._id : role)

accountGuard.isAdmin = role => !!role && permissions.canThis(role, 'admin:*')

/**
 * @param {Object} actor User making the change
 * @param {Object} target Account being changed
 * @param {String} [newRole] Role requested for the account, if any
 * @returns {String|null} Reason for refusing the change, null if it is allowed
 */
accountGuard.refuseChange = (actor, target, newRole) => {
  if (accountGuard.isAdmin(actor.role)) return null
  if (accountGuard.isAdmin(target.role)) return 'Only admins can change admin accounts'
  if (newRole !== undefined && newRole !== null && newRole.length !== 0 && (typeof newRole !== 'string' || newRole !== idOf(target.role))) {
    return 'Only admins can change roles'
  }
  return null
}

/** Role for a new account: free choice for admins, the default user role for everyone else. */
accountGuard.roleForNewAccount = async (actor, requestedRole) => {
  if (accountGuard.isAdmin(actor.role)) return requestedRole
  const setting = await settingSchema.getSetting('role:user:default')
  if (!setting || !setting.value) throw new Error('Default user role is not set')
  if (accountGuard.isAdmin(setting.value)) throw new Error('Default user role must not be an admin role')
  return setting.value
}

module.exports = accountGuard

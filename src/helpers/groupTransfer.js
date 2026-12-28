const mongoose = require('mongoose')
const winston = require('../logger')
const GroupSchema = require('../models/group')
const GroupTransferRequest = require('../models/groupTransferRequest')
const { resolveVisibleGroups, assertUsersCanAccessGroup } = require('./visibleGroups')

// -------------------------------------------------------------------
// Group transfer approval (#group-transfer-approval).
//
// "Own group" = a group the user is responsible for, i.e. exactly what
// resolveVisibleGroups returns: team→department for agents/admins (they are
// never group members, see stripAgentsFromGroups), membership for everyone
// else. Admins are exempt and move directly. Agents moving a ticket into any
// other group file a GroupTransferRequest that the agents responsible for
// the target group decide on.
// -------------------------------------------------------------------

const REMINDER_INTERVAL_MS = 14 * 24 * 60 * 60 * 1000

function idOf (value) {
  if (!value) return null
  return (value._id || value).toString()
}

function badRequest (message, statusCode) {
  const err = new Error(message)
  err.statusCode = statusCode
  err.status = statusCode
  return err
}

async function isResponsibleForGroup (user, groupId) {
  if (!user || !user.role || !groupId) return false
  const visible = await resolveVisibleGroups(user)
  return visible.some(id => idOf(id) === idOf(groupId))
}

function isAdminUser (user) {
  return !!(user && user.role && user.role.isAdmin)
}

// May `user` move a ticket into `groupId` without an approval? Admins always,
// everyone else only into a group they are responsible for (that also covers
// the caller's own #privatetickets group).
async function canUseGroupDirectly (user, groupId) {
  if (isAdminUser(user)) return true
  return isResponsibleForGroup(user, groupId)
}

// May `user` name `groupId` as a move target at all? Own groups always.
// Agents/admins may also pick any other existing group (the move then needs
// an approval, or happens directly for admins), except private ones.
async function isValidTarget (user, groupId) {
  if (await isResponsibleForGroup(user, groupId)) return true
  if (!user.role.isAdmin && !user.role.isAgent) return false
  if (!mongoose.Types.ObjectId.isValid(idOf(groupId))) return false
  return !!(await GroupSchema.exists({ _id: idOf(groupId), private: { $ne: true } }))
}

function roleHasGrant (role, grant) {
  if (!role || global.roles === undefined) return false
  const r = global.roles.find(x => x.normalized === role.normalized)
  return !!(r && r.grants && r.grants.indexOf(grant) !== -1)
}

function isAgentOrAdminRole (role) {
  return roleHasGrant(role, 'admin:*') || roleHasGrant(role, 'agent:*')
}

async function getAgentAndAdminUsers () {
  const User = require('../models/user')
  const all = await User.find({ deleted: false })
  return all.filter(u => isAgentOrAdminRole(u.role))
}

// Approvers of a group: the agents and admins responsible for it. If no
// (non-admin) agent is, all admins decide, so a request can never get stuck
// without anyone to ask.
async function getApproversForGroup (groupId) {
  const candidates = await getAgentAndAdminUsers()
  const responsible = await Promise.all(candidates.map(u => isResponsibleForGroup(u, groupId)))
  const approvers = candidates.filter((u, i) => responsible[i])
  if (approvers.some(u => !roleHasGrant(u.role, 'admin:*'))) return approvers
  return candidates.filter(u => roleHasGrant(u.role, 'admin:*'))
}

async function isApproverForGroup (user, groupId) {
  if (!user) return false
  return (await getApprovableGroupIds(user)).includes(idOf(groupId))
}

// Approvers may READ a ticket of a foreign group while its transfer request
// is pending (they have to judge it). Returns that request, or null.
async function getPendingRequestToDecide (user, ticketId) {
  const request = await GroupTransferRequest.getPendingForTicket(ticketId)
  if (!request || !(await isApproverForGroup(user, request.toGroup))) return null
  return request
}

// Group ids `user` is an approver for (used to build the "incoming" box).
async function getApprovableGroupIds (user) {
  if (!isAgentOrAdminRole(user.role)) return []
  const ids = new Set((await resolveVisibleGroups(user)).map(idOf))

  if (roleHasGrant(user.role, 'admin:*')) {
    // Fallback: groups no agent is responsible for are decided by admins.
    const agents = (await getAgentAndAdminUsers()).filter(u => !roleHasGrant(u.role, 'admin:*'))
    const covered = new Set((await Promise.all(agents.map(resolveVisibleGroups))).flat().map(idOf))
    const all = await GroupSchema.find({ private: { $ne: true } }).select('_id').lean()
    all.map(idOf).filter(id => !covered.has(id)).forEach(id => ids.add(id))
  }

  return [...ids]
}

async function notifyUsers (userIds, actingUserId, title, message, data) {
  const Notification = require('../models/notification')
  const unique = [...new Set((userIds || []).filter(Boolean).map(idOf))]
  for (const owner of unique) {
    if (actingUserId && owner === idOf(actingUserId)) continue
    try {
      await new Notification({ owner, title, message, type: data && data.notificationType ? data.notificationType : 0, data, unread: true }).save()
    } catch (err) {
      winston.warn('groupTransfer notify failed: ' + (err && err.message ? err.message : err))
    }
  }
}

function ticketRef (ticket) {
  return { _id: ticket._id, uid: ticket.uid, subject: ticket.subject }
}

function emitChanged (request, ticket) {
  try {
    const emitter = require('../emitter')
    emitter.emit('ticket:transfer:changed', {
      _id: request._id,
      status: request.status,
      ticket: ticket ? ticketRef(ticket) : request.ticket,
      fromGroup: idOf(request.fromGroup),
      toGroup: idOf(request.toGroup)
    })
  } catch (err) {
    winston.warn('groupTransfer emit failed: ' + err.message)
  }
}

async function groupName (groupId) {
  const g = await GroupSchema.findOne({ _id: idOf(groupId) }).select('name').lean()
  return g ? g.name : idOf(groupId)
}

function sanitizeText (raw) {
  if (typeof raw !== 'string') return ''
  const sanitizeHtml = require('sanitize-html')
  return sanitizeHtml(raw, { allowedTags: [], allowedAttributes: {} }).trim()
}

// Throws 400 (no reason) / 409 (already one pending). Returns the
// sanitized reason.
async function assertCanRequest (ticket, rawReason) {
  const reason = sanitizeText(rawReason)
  if (!reason) throw badRequest('Begründung für Gruppenwechsel erforderlich', 400)

  const existing = await GroupTransferRequest.exists({ ticket: ticket._id, status: 'pending' })
  if (existing) throw badRequest('Für dieses Ticket ist bereits eine Übertragungsanfrage offen', 409)
  return reason
}

// Creates the pending request. Does NOT touch the ticket's group. Throws
// 400 (no reason) / 409 (already one pending).
async function createRequest (ticket, toGroupId, user, rawReason) {
  const reason = await assertCanRequest(ticket, rawReason)

  let request
  try {
    request = await GroupTransferRequest.create({
      ticket: ticket._id,
      fromGroup: idOf(ticket.group),
      toGroup: idOf(toGroupId),
      requestedBy: user._id,
      reason
    })
  } catch (err) {
    // Unique partial index lost a race with a parallel request.
    if (err && err.code === 11000) throw badRequest('Für dieses Ticket ist bereits eine Übertragungsanfrage offen', 409)
    throw err
  }

  const toName = await groupName(toGroupId)
  ticket.history.push({
    action: 'ticket:transfer:requested',
    description: 'Übertragung an ' + toName + ' angefragt: ' + reason,
    owner: user._id
  })

  const approvers = await getApproversForGroup(toGroupId)
  await notifyUsers(
    approvers.map(a => a._id),
    user._id,
    'Übertragungsanfrage für Ticket #' + ticket.uid,
    (user.fullname || 'Jemand') + ' möchte das Ticket an ' + toName + ' übertragen: ' + reason,
    { ticket: ticketRef(ticket), transferRequestId: idOf(request._id), kind: 'transfer:requested', notificationType: 1 }
  )
  emitChanged(request, ticket)

  return request
}

// Withdraws the ticket's pending request (if any) and records `description`
// in the ticket history. Caller saves the ticket. Returns the request or null.
async function withdrawPendingForTicket (ticket, userId, suffix) {
  const request = await GroupTransferRequest.findOneAndUpdate(
    { ticket: ticket._id, status: 'pending' },
    { $set: { status: 'withdrawn', decidedBy: userId, decidedAt: new Date() } },
    { returnDocument: 'after' }
  )
  if (!request) return null

  const toName = await groupName(request.toGroup)
  ticket.history.push({
    action: 'ticket:transfer:withdrawn',
    description: 'Übertragungsanfrage an ' + toName + ' zurückgezogen' + (suffix ? ' (' + suffix + ')' : ''),
    owner: userId
  })
  emitChanged(request, ticket)
  return request
}

// Closing a ticket withdraws its pending request. `statusId` is the status
// just set (id or populated doc). Caller saves the ticket.
async function withdrawIfResolved (ticket, userId, statusId) {
  const id = idOf(statusId !== undefined ? statusId : ticket.status)
  if (!id) return null
  const Status = require('../models/ticketStatus')
  const status = await Status.findOne({ _id: id }).lean()
  if (!status || !status.isResolved) return null
  return withdrawPendingForTicket(ticket, userId, 'Ticket geschlossen')
}

async function canAccess (userId, groupId) {
  try {
    await assertUsersCanAccessGroup([userId], groupId)
    return true
  } catch (err) {
    if (err.statusCode !== 403) throw err
    return false
  }
}

// After a move: removes the assignee and the additional assignees who cannot
// see the ticket's (new) group and records each in the history. The primary
// assignee is also taken off the additional list. Caller saves the ticket.
async function removeAssigneesWithoutAccess (ticket, userId) {
  const User = require('../models/user')
  const toName = await groupName(ticket.group)
  const record = async (action, label, id) => {
    const person = await User.findOne({ _id: id }).select('fullname').lean()
    ticket.history.push({
      action,
      description: label + ' ' + (person ? person.fullname : 'unbekannt') + ' entfernt: kein Zugriff auf ' + toName,
      owner: userId
    })
  }

  const primary = idOf(ticket.assignee)
  if (primary && !(await canAccess(primary, ticket.group))) {
    ticket.assignee = undefined
    await record('ticket:set:assignee', 'Bearbeiter', primary)
  }

  const additional = (ticket.additionalAssignees || []).map(idOf)
  const kept = []
  for (const id of additional) {
    if (id === idOf(ticket.assignee)) continue
    if (await canAccess(id, ticket.group)) kept.push(id)
    else await record('ticket:set:additionalAssignees', 'Weiterer Bearbeiter', id)
  }
  if (kept.length !== additional.length) ticket.additionalAssignees = kept
}

async function removeForTicket (ticketId) {
  if (!ticketId) return
  try {
    await GroupTransferRequest.deleteMany({ ticket: idOf(ticketId), status: 'pending' })
  } catch (err) {
    winston.warn('groupTransfer cleanup failed: ' + err.message)
  }
}

// Daily reminder: pending requests older than 14 days whose approvers were
// not reminded within the last 14 days.
async function sendReminders (now) {
  const ref = now || new Date()
  const cutoff = new Date(ref.getTime() - REMINDER_INTERVAL_MS)
  const due = await GroupTransferRequest.find({
    status: 'pending',
    createdAt: { $lte: cutoff },
    $or: [{ lastRemindedAt: { $exists: false } }, { lastRemindedAt: null }, { lastRemindedAt: { $lte: cutoff } }]
  }).populate({ path: 'ticket', select: '_id uid subject deleted' })

  let reminded = 0
  for (const request of due) {
    if (!request.ticket || request.ticket.deleted) continue
    const toName = await groupName(request.toGroup)
    const approvers = await getApproversForGroup(request.toGroup)
    await notifyUsers(
      approvers.map(a => a._id),
      null,
      'Erinnerung: Übertragungsanfrage für Ticket #' + request.ticket.uid,
      'Die Übertragung an ' + toName + ' wartet seit über 14 Tagen auf eine Entscheidung.',
      { ticket: ticketRef(request.ticket), transferRequestId: idOf(request._id), kind: 'transfer:reminder', notificationType: 1 }
    )
    request.lastRemindedAt = ref
    await request.save()
    reminded++
  }
  return reminded
}

module.exports = {
  REMINDER_INTERVAL_MS,
  idOf,
  isResponsibleForGroup,
  isValidTarget,
  isAdminUser,
  canUseGroupDirectly,
  getApproversForGroup,
  isApproverForGroup,
  getApprovableGroupIds,
  getPendingRequestToDecide,
  notifyUsers,
  emitChanged,
  groupName,
  ticketRef,
  sanitizeText,
  badRequest,
  canAccess,
  removeAssigneesWithoutAccess,
  assertCanRequest,
  createRequest,
  withdrawPendingForTicket,
  withdrawIfResolved,
  removeForTicket,
  sendReminders
}

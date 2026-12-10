const winston = require('../logger')
const GroupSchema = require('../models/group')
const GroupTransferRequest = require('../models/groupTransferRequest')

// -------------------------------------------------------------------
// Group transfer approval (#group-transfer-approval).
//
// "Foreign group" = a group the user is NOT a direct member of. Visibility
// via team→department does not count. Admins are exempt and keep moving /
// creating directly. Everyone else moving a ticket into a foreign group
// files a GroupTransferRequest that the target group's agents/admins
// decide on.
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

async function isMemberOfGroup (userId, groupId) {
  if (!userId || !groupId) return false
  const count = await GroupSchema.countDocuments({ _id: idOf(groupId), members: idOf(userId) })
  return count > 0
}

function isAdminUser (user) {
  return !!(user && user.role && user.role.isAdmin)
}

// May `user` move a ticket into / create a ticket in `groupId` without an
// approval? Admins always, everyone else only as a direct member (that also
// covers the caller's own #privatetickets group, whose owner is its member).
async function canUseGroupDirectly (user, groupId) {
  if (isAdminUser(user)) return true
  return isMemberOfGroup(user._id, groupId)
}

function roleHasGrant (role, grant) {
  if (!role || global.roles === undefined) return false
  const r = global.roles.find(x => x.normalized === role.normalized)
  return !!(r && r.grants && r.grants.indexOf(grant) !== -1)
}

function isAgentOrAdminRole (role) {
  return roleHasGrant(role, 'admin:*') || roleHasGrant(role, 'agent:*')
}

// Approvers of a group: its agent/admin members. If the group has none, all
// admins decide (so a request can never get stuck without anyone to ask).
async function getApproversForGroup (groupId) {
  const User = require('../models/user')
  const group = await GroupSchema.findOne({ _id: idOf(groupId) }).select('members').lean()
  const memberIds = group && Array.isArray(group.members) ? group.members.map(idOf) : []

  if (memberIds.length > 0) {
    const members = await User.find({ _id: { $in: memberIds }, deleted: false })
    const approvers = members.filter(u => isAgentOrAdminRole(u.role))
    if (approvers.length > 0) return approvers
  }

  const all = await User.find({ deleted: false })
  return all.filter(u => roleHasGrant(u.role, 'admin:*'))
}

async function isApproverForGroup (user, groupId) {
  if (!user) return false
  const approvers = await getApproversForGroup(groupId)
  const uid = idOf(user._id)
  return approvers.some(a => idOf(a._id) === uid)
}

// Group ids `user` is an approver for (used to build the "incoming" box).
async function getApprovableGroupIds (user) {
  const ids = new Set()
  if (isAgentOrAdminRole(user.role)) {
    const memberGroups = await GroupSchema.find({ members: idOf(user._id) }).select('_id').lean()
    memberGroups.forEach(g => ids.add(idOf(g._id)))
  }

  if (roleHasGrant(user.role, 'admin:*')) {
    // Fallback: groups without any agent/admin member are decided by admins.
    const all = await GroupSchema.find({}).select('_id members').lean()
    for (const g of all) {
      if (ids.has(idOf(g._id))) continue
      const approvers = await getApproversForGroup(g._id)
      if (approvers.some(a => idOf(a._id) === idOf(user._id))) ids.add(idOf(g._id))
    }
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
  isMemberOfGroup,
  isAdminUser,
  canUseGroupDirectly,
  getApproversForGroup,
  isApproverForGroup,
  getApprovableGroupIds,
  notifyUsers,
  emitChanged,
  groupName,
  ticketRef,
  sanitizeText,
  badRequest,
  assertCanRequest,
  createRequest,
  withdrawPendingForTicket,
  withdrawIfResolved,
  removeForTicket,
  sendReminders
}

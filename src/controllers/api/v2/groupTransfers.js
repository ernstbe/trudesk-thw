/*
 *       .                             .o8                     oooo
 *    .o8                             "888                     `888
 *  .o888oo oooo d8b oooo  oooo   .oooo888   .ooooo.   .oooo.o  888  oooo
 *    888   `888""8P `888  `888  d88' `888  d88' `88b d88(  "8  888 .8P'
 *    888    888      888   888  888   888  888ooo888 `"Y88b.   888888.
 *    888 .  888      888   888  888   888  888    .o o.  )88b  888 `88b.
 *    "888" d888b     `V88V"V8P' `Y8bod88P" `Y8bod8P' 8""888P' o888o o888o
 *  ========================================================================
 */

// -------------------------------------------------------------------
// Group transfer approval board (#group-transfer-approval).
//
// Requests are filed by applyTicketUpdate (PUT /tickets/:uid with
// `group` + `groupTransferReason`, answered with 202). These endpoints list
// them and let the target group's approvers (agent/admin members, else all
// admins) approve or deny, and the requester withdraw.
// -------------------------------------------------------------------

const mongoose = require('mongoose')
const xss = require('xss')
const marked = require('marked')
const apiUtils = require('../apiUtils')
const logger = require('../../../logger')
const emitter = require('../../../emitter')
const Ticket = require('../../../models/ticket')
const GroupTransferRequest = require('../../../models/groupTransferRequest')
const groupTransfer = require('../../../helpers/groupTransfer')
const { assertTicketGroupVisible, assertUsersCanAccessGroup } = require('../../../helpers/visibleGroups')

const { idOf } = groupTransfer

const groupTransfers = {}

async function decorate (request, user, approvableGroupIds) {
  const obj = request.toObject ? request.toObject({ virtuals: false }) : request
  const ticketId = idOf(obj.ticket)
  const toGroupId = idOf(obj.toGroup)

  const denials = ticketId && toGroupId ? await GroupTransferRequest.getPreviousDenials(ticketId, toGroupId) : []
  obj.previousDenials = denials
    .filter(d => idOf(d._id) !== idOf(obj._id))
    .map(d => ({
      _id: d._id,
      reason: d.reason,
      decisionComment: d.decisionComment,
      decidedBy: d.decidedBy,
      decidedAt: d.decidedAt,
      requestedBy: d.requestedBy
    }))

  const isPending = obj.status === 'pending'
  const canApprove = approvableGroupIds
    ? approvableGroupIds.includes(toGroupId)
    : await groupTransfer.isApproverForGroup(user, toGroupId)
  obj.canDecide = isPending && canApprove
  obj.canWithdraw = isPending && idOf(obj.requestedBy) === idOf(user._id)
  return obj
}

function parsePaging (query) {
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 200)
  const page = Math.max(parseInt(query.page, 10) || 0, 0)
  return { limit, page }
}

async function deletedTicketIds () {
  return Ticket.find({ deleted: true }).distinct('_id')
}

// GET /api/v2/transfer-requests?box=incoming|outgoing&status=&page&limit
groupTransfers.list = async function (req, res) {
  const box = req.query.box === 'outgoing' ? 'outgoing' : 'incoming'
  const status = req.query.status
  if (status !== undefined && status !== '' && !GroupTransferRequest.STATUSES.includes(status)) {
    return apiUtils.sendApiError(res, 400, 'Invalid status')
  }
  const { limit, page } = parsePaging(req.query)

  try {
    const query = { ticket: { $nin: await deletedTicketIds() } }
    if (status) query.status = status

    let approvable = null
    if (box === 'outgoing') {
      query.requestedBy = req.user._id
    } else {
      approvable = await groupTransfer.getApprovableGroupIds(req.user)
      query.toGroup = { $in: approvable }
    }

    const [count, requests] = await Promise.all([
      GroupTransferRequest.countDocuments(query),
      GroupTransferRequest.find(query)
        .sort({ createdAt: -1 })
        .skip(page * limit)
        .limit(limit)
        .populate(GroupTransferRequest.POPULATE)
        .exec()
    ])

    if (!approvable) approvable = await groupTransfer.getApprovableGroupIds(req.user)
    const transferRequests = []
    for (const r of requests) transferRequests.push(await decorate(r, req.user, approvable))

    return apiUtils.sendApiSuccess(res, { transferRequests, count, page, limit })
  } catch (err) {
    logger.warn(err)
    return apiUtils.sendApiError(res, 500, err.message)
  }
}

// GET /api/v2/transfer-requests/count — pending requests I can decide on.
groupTransfers.count = async function (req, res) {
  try {
    const approvable = await groupTransfer.getApprovableGroupIds(req.user)
    const count = await GroupTransferRequest.countDocuments({
      status: 'pending',
      toGroup: { $in: approvable },
      ticket: { $nin: await deletedTicketIds() }
    })
    return apiUtils.sendApiSuccess(res, { count })
  } catch (err) {
    logger.warn(err)
    return apiUtils.sendApiError(res, 500, err.message)
  }
}

async function loadVisibleTicket (req, res) {
  const ticket = await Ticket.getTicketByUid(req.params.uid)
  if (!ticket) {
    apiUtils.sendApiError(res, 404, 'Ticket not found')
    return null
  }
  try {
    await assertTicketGroupVisible(req.user, ticket)
  } catch (e) {
    apiUtils.sendApiError(res, 403, 'Forbidden')
    return null
  }
  return ticket
}

// GET /api/v2/tickets/:uid/transfer-request — the ticket's pending request.
groupTransfers.forTicket = async function (req, res) {
  try {
    const ticket = await loadVisibleTicket(req, res)
    if (!ticket) return
    const request = await GroupTransferRequest.getPendingForTicket(ticket._id)
    if (!request) return apiUtils.sendApiError(res, 404, 'No pending transfer request')
    return apiUtils.sendApiSuccess(res, { transferRequest: await decorate(request, req.user) })
  } catch (err) {
    logger.warn(err)
    return apiUtils.sendApiError(res, 500, err.message)
  }
}

// GET /api/v2/tickets/:uid/transfer-requests — every request of the ticket
// (newest first), e.g. to show earlier denials before asking again.
groupTransfers.historyForTicket = async function (req, res) {
  try {
    const ticket = await loadVisibleTicket(req, res)
    if (!ticket) return
    const requests = await GroupTransferRequest.find({ ticket: ticket._id })
      .sort({ createdAt: -1 })
      .populate(GroupTransferRequest.POPULATE)
      .exec()
    const approvable = await groupTransfer.getApprovableGroupIds(req.user)
    const transferRequests = []
    for (const r of requests) transferRequests.push(await decorate(r, req.user, approvable))
    return apiUtils.sendApiSuccess(res, { transferRequests })
  } catch (err) {
    logger.warn(err)
    return apiUtils.sendApiError(res, 500, err.message)
  }
}

async function loadRequest (req, res) {
  const id = req.params.id
  if (!mongoose.Types.ObjectId.isValid(id)) {
    apiUtils.sendApiError(res, 404, 'Transfer request not found')
    return null
  }
  const request = await GroupTransferRequest.findOne({ _id: id })
  if (!request) {
    apiUtils.sendApiError(res, 404, 'Transfer request not found')
    return null
  }
  return request
}

// Atomically moves a pending request to its final state. Returns null if
// somebody else decided first (→ 409).
async function claim (id, update) {
  return GroupTransferRequest.findOneAndUpdate({ _id: id, status: 'pending' }, { $set: update }, { returnDocument: 'after' })
}

async function revert (id) {
  try {
    await GroupTransferRequest.updateOne(
      { _id: id },
      { $set: { status: 'pending' }, $unset: { decidedBy: 1, decidedAt: 1, decisionComment: 1, newAssignee: 1 } }
    )
  } catch (e) {
    logger.warn('groupTransfer revert failed: ' + e.message)
  }
}

async function canAccess (userId, groupId) {
  try {
    await assertUsersCanAccessGroup([userId], groupId)
    return true
  } catch (e) {
    return false
  }
}

async function respondWith (res, request, user, ticket) {
  const populated = await GroupTransferRequest.findOne({ _id: request._id }).populate(GroupTransferRequest.POPULATE)
  const body = { transferRequest: await decorate(populated, user) }
  if (ticket) body.ticket = ticket
  return apiUtils.sendApiSuccess(res, body)
}

// POST /api/v2/transfer-requests/:id/approve  { assigneeId? }
groupTransfers.approve = async function (req, res) {
  try {
    const request = await loadRequest(req, res)
    if (!request) return

    if (!(await groupTransfer.isApproverForGroup(req.user, request.toGroup))) {
      return apiUtils.sendApiError(res, 403, 'Forbidden: not an approver of the target group')
    }
    if (request.status !== 'pending') return apiUtils.sendApiError(res, 409, 'Transfer request already decided')

    const body = req.body || {}
    let assigneeId = null
    if (body.assigneeId !== undefined && body.assigneeId !== null && body.assigneeId !== '') {
      assigneeId = String(body.assigneeId._id || body.assigneeId)
      if (!mongoose.Types.ObjectId.isValid(assigneeId)) return apiUtils.sendApiError(res, 400, 'Invalid assignee')
      if (!(await canAccess(assigneeId, request.toGroup))) {
        return apiUtils.sendApiError(res, 403, 'Forbidden: assignee has no access to the target group')
      }
    }

    const ticket = await Ticket.getTicketById(request.ticket)
    if (!ticket) return apiUtils.sendApiError(res, 404, 'Ticket not found')

    const update = { status: 'approved', decidedBy: req.user._id, decidedAt: new Date() }
    if (assigneeId) update.newAssignee = assigneeId
    const claimed = await claim(request._id, update)
    if (!claimed) return apiUtils.sendApiError(res, 409, 'Transfer request already decided')

    let saved
    try {
      const fromName = await groupTransfer.groupName(claimed.fromGroup)
      const toName = await groupTransfer.groupName(claimed.toGroup)
      const requester = await require('../../../models/user').findOne({ _id: claimed.requestedBy }).select('fullname')

      await ticket.setTicketGroup(req.user._id, claimed.toGroup)
      ticket.history.push({
        action: 'ticket:transfer:approved',
        description:
          'Übertragung von ' + fromName + ' an ' + toName + ' genehmigt (Anfrage von ' + (requester ? requester.fullname : 'unbekannt') + ')',
        owner: req.user._id
      })

      const previousAssigneeId = idOf(ticket.assignee)
      let newlyAssigned = null
      if (assigneeId) {
        if (assigneeId !== previousAssigneeId) {
          ticket.assignee = assigneeId
          ticket.history.push({ action: 'ticket:set:assignee', description: 'Assignee was set', owner: req.user._id })
          ticket.addSubscriber(assigneeId)
          newlyAssigned = assigneeId
        }
      } else if (previousAssigneeId && !(await canAccess(previousAssigneeId, claimed.toGroup))) {
        ticket.clearAssignee(req.user._id)
      }

      // Additional assignees who cannot see the target group lose the slot,
      // as does the new primary assignee (primary stays primary).
      const additional = (ticket.additionalAssignees || []).map(idOf)
      const kept = []
      for (const id of additional) {
        if (id === idOf(ticket.assignee)) continue
        if (await canAccess(id, claimed.toGroup)) kept.push(id)
      }
      if (kept.length !== additional.length) await ticket.setAdditionalAssignees(req.user._id, kept)

      saved = await ticket.save()

      if (newlyAssigned) {
        emitter.emit('ticket:subscriber:update', { user: newlyAssigned, subscribe: true })
        await require('../../../helpers/notifyAssignee')(newlyAssigned, req.user._id, saved)
      }

      await groupTransfer.notifyUsers(
        [claimed.requestedBy],
        req.user._id,
        'Übertragung genehmigt: Ticket #' + saved.uid,
        'Das Ticket wurde an ' + toName + ' übertragen.',
        { ticket: groupTransfer.ticketRef(saved), transferRequestId: idOf(claimed._id), kind: 'transfer:approved', notificationType: 0 }
      )
    } catch (err) {
      await revert(request._id)
      throw err
    }

    groupTransfer.emitChanged(claimed, saved)
    return respondWith(res, claimed, req.user, saved)
  } catch (err) {
    if (err.statusCode === 403) return apiUtils.sendApiError(res, 403, err.message)
    logger.warn(err)
    return apiUtils.sendApiError(res, 500, err.message)
  }
}

// POST /api/v2/transfer-requests/:id/deny  { comment }
groupTransfers.deny = async function (req, res) {
  try {
    const request = await loadRequest(req, res)
    if (!request) return

    if (!(await groupTransfer.isApproverForGroup(req.user, request.toGroup))) {
      return apiUtils.sendApiError(res, 403, 'Forbidden: not an approver of the target group')
    }
    if (request.status !== 'pending') return apiUtils.sendApiError(res, 409, 'Transfer request already decided')

    const comment = groupTransfer.sanitizeText((req.body || {}).comment)
    if (!comment) return apiUtils.sendApiError(res, 400, 'Begründung für die Ablehnung erforderlich')

    const ticket = await Ticket.getTicketById(request.ticket)
    if (!ticket) return apiUtils.sendApiError(res, 404, 'Ticket not found')

    const claimed = await claim(request._id, {
      status: 'denied',
      decidedBy: req.user._id,
      decidedAt: new Date(),
      decisionComment: comment
    })
    if (!claimed) return apiUtils.sendApiError(res, 409, 'Transfer request already decided')

    let saved
    let noteDoc
    try {
      const toName = await groupTransfer.groupName(claimed.toGroup)

      // Internal note (agents/admins only) — the requester gets the reason
      // through their notification, since they may not see notes.
      noteDoc = {
        owner: req.user._id,
        date: new Date(),
        note: xss(marked.parse('Übertragung an ' + toName + ' abgelehnt: ' + comment))
      }
      ticket.notes.push(noteDoc)
      ticket.history.push({
        action: 'ticket:transfer:denied',
        description: 'Übertragung an ' + toName + ' abgelehnt',
        owner: req.user._id
      })
      saved = await ticket.save()

      await groupTransfer.notifyUsers(
        [claimed.requestedBy],
        req.user._id,
        'Übertragung abgelehnt: Ticket #' + saved.uid,
        toName + ' hat die Übertragung abgelehnt: ' + comment,
        {
          ticket: groupTransfer.ticketRef(saved),
          transferRequestId: idOf(claimed._id),
          kind: 'transfer:denied',
          comment,
          notificationType: 2
        }
      )
    } catch (err) {
      await revert(request._id)
      throw err
    }

    emitter.emit('ticket:note:added', saved, noteDoc)
    groupTransfer.emitChanged(claimed, saved)
    return respondWith(res, claimed, req.user)
  } catch (err) {
    logger.warn(err)
    return apiUtils.sendApiError(res, 500, err.message)
  }
}

// POST /api/v2/transfer-requests/:id/withdraw — requester only.
groupTransfers.withdraw = async function (req, res) {
  try {
    const request = await loadRequest(req, res)
    if (!request) return

    if (idOf(request.requestedBy) !== idOf(req.user._id)) {
      return apiUtils.sendApiError(res, 403, 'Forbidden: only the requester may withdraw')
    }
    if (request.status !== 'pending') return apiUtils.sendApiError(res, 409, 'Transfer request already decided')

    const ticket = await Ticket.getTicketById(request.ticket)
    if (!ticket) return apiUtils.sendApiError(res, 404, 'Ticket not found')

    const withdrawn = await groupTransfer.withdrawPendingForTicket(ticket, req.user._id)
    if (!withdrawn || idOf(withdrawn._id) !== idOf(request._id)) {
      return apiUtils.sendApiError(res, 409, 'Transfer request already decided')
    }
    await ticket.save()

    return respondWith(res, withdrawn, req.user)
  } catch (err) {
    logger.warn(err)
    return apiUtils.sendApiError(res, 500, err.message)
  }
}

module.exports = groupTransfers

/*
 *       .                             .o8                     oooo
 *    .o8                             "888                     `888
 *  .o888oo oooo d8b oooo  oooo   .oooo888   .ooooo.   .oooo.o  888  oooo
 *    888   `888""8P `888  `888  d88' `888  d88' `88b d88(  "8  888 .8P'
 *    888    888      888   888  888   888  888ooo888 `"Y88b.   888888.
 *    888 .  888      888   888  888   888  888    .o o.  )88b  888 `88b.
 *    "888" d888b     `V88V"V8P' `Y8bod88P" `Y8bod8P' 8""888P' o888o o888o
 *  ========================================================================
 *  Author:     Chris Brame
 *  Updated:    1/20/19 4:43 PM
 *  Copyright (c) 2014-2019. All rights reserved.
 */

const dayjs = require('../../../helpers/dayjs')
const winston = require('../../../logger')
const permissions = require('../../../permissions')
const emitter = require('../../../emitter')
const xss = require('xss')
const sanitizeHtml = require('sanitize-html')

const apiTickets = {}

// Group ids a v1 ticket read (list, search, single) may surface: the shared
// resolveVisibleGroups set (which includes the caller's own #privatetickets
// group even for agents/admins, whose department mapping never contains
// it), plus public groups for tickets:public holders, as v1 always did.
async function v1VisibleGroupIds (user) {
  const { resolveVisibleGroups } = require('../../../helpers/visibleGroups')
  const ids = await resolveVisibleGroups(user)
  if (permissions.canThis(user.role, 'tickets:public')) {
    const groupModel = require('../../../models/group')
    const publicGroups = await groupModel.getAllPublicGroups()
    for (const g of publicGroups) {
      if (!ids.some(id => id.toString() === g._id.toString())) ids.push(g._id)
    }
  }
  return ids
}

function buildGraphData (arr, days, callback) {
  const graphData = []
  const today = dayjs()
    .hour(23)
    .minute(59)
    .second(59)
  const timespanArray = []
  for (let i = days; i--;) {
    timespanArray.push(i)
  }

  timespanArray.forEach(function (day) {
    const obj = {}
    const d = today.clone().subtract(day, 'd')
    obj.date = d.format('YYYY-MM-DD')

    let $dateCount = arr.filter(function (v) {
      return (
        v.date <= d.toDate() &&
        v.date >=
          d
            .clone()
            .subtract(1, 'd')
            .toDate()
      )
    })

    $dateCount = $dateCount.length
    obj.value = $dateCount
    graphData.push(obj)
  })

  if (typeof callback === 'function') {
    return callback(graphData)
  }

  return graphData
}

function buildAvgResponse (ticketArray, callback) {
  const cbObj = {}
  const $ticketAvg = []
  ticketArray.forEach(function (ticket) {
    if (ticket.comments === undefined || ticket.comments.length < 1) return

    const ticketDate = dayjs(ticket.date)
    const firstCommentDate = dayjs(ticket.comments[0].date)

    const diff = firstCommentDate.diff(ticketDate, 'seconds')
    $ticketAvg.push(diff)
  })

  const ticketAvgTotal = $ticketAvg.reduce(function (m, x) {
    return m + x
  }, 0)

  const tvt = dayjs.duration(Math.round(ticketAvgTotal / $ticketAvg.length), 'seconds').asHours()
  cbObj.avgResponse = Math.floor(tvt)

  if (typeof callback === 'function') {
    return callback(cbObj)
  }

  return cbObj
}

/**
 * @api {get} /api/v1/tickets/ Get Tickets
 * @apiName getTickets
 * @apiDescription Gets tickets for the given User
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets
 *
 * @apiSuccess {object}     _id                 The MongoDB ID
 * @apiSuccess {number}     uid                 Unique ID (seq num)
 * @apiSuccess {object}     owner               User
 * @apiSuccess {object}     owner._id           The MongoDB ID of Owner
 * @apiSuccess {string}     owner.username      Username
 * @apiSuccess {string}     owner.fullname      User Full Name
 * @apiSuccess {string}     owner.email         User Email Address
 * @apiSuccess {string}     owner.role          User Permission Role
 * @apiSuccess {string}     owner.title         User Title
 * @apiSuccess {string}     owner.image         User Image Rel Path
 * @apiSuccess {object}     group               Group
 * @apiSuccess {object}     group._id           Group MongoDB ID
 * @apiSuccess {string}     group.name          Group Name
 * @apiSuccess {object}     assignee            User Assigned
 * @apiSuccess {object}     assignee._id        The MongoDB ID of Owner
 * @apiSuccess {string}     assignee.username   Username
 * @apiSuccess {string}     assignee.fullname   User Full Name
 * @apiSuccess {string}     assignee.email      User Email Address
 * @apiSuccess {string}     assignee.role       User Permission Role
 * @apiSuccess {string}     assignee.title      User Title
 * @apiSuccess {string}     assignee.image      User Image Rel Path
 * @apiSuccess {date}       date                Created Date
 * @apiSuccess {date}       updated             Last Updated DateTime
 * @apiSuccess {boolean}    deleted             Deleted Flag
 * @apiSuccess {object}     type                Ticket Type
 * @apiSuccess {object}     type._id            Type MongoDB ID
 * @apiSuccess {string}     type.name           Type Name
 * @apiSuccess {number}     status              Status of Ticket
 * @apiSuccess {number}     prioirty            Prioirty of Ticket
 * @apiSuccess {array}      tags                Array of Tags
 * @apiSuccess {string}     subject             Subject Text
 * @apiSuccess {string}     issue               Issue Text
 * @apiSuccess {date}       closedDate          Date Ticket was closed
 * @apiSuccess {array}      comments            Array of Comments
 * @apiSuccess {array}      attachments         Array of Attachments
 * @apiSuccess {array}      history             Array of History items
 *
 */
apiTickets.get = async function (req, res) {
  const l = req.query.limit ? req.query.limit : 10
  const limit = parseInt(l)
  const page = parseInt(req.query.page)
  const assignedSelf = req.query.assignedself
  const status = req.query.status
  const user = req.user

  const object = {
    user,
    limit,
    page,
    assignedSelf,
    status
  }

  const ticketModel = require('../../../models/ticket')

  try {
    const grps = await v1VisibleGroupIds(user)

    const results = await ticketModel.getTicketsWithObject(grps, object)

    if (!permissions.canThis(user.role, 'comments:view')) {
      results.forEach(function (ticket) {
        ticket.comments = []
      })
    }

    if (!permissions.canThis(user.role, 'tickets:notes')) {
      results.forEach(function (ticket) {
        ticket.notes = []
      })
    }

    // sanitize
    results.forEach(function (ticket) {
      ticket.subscribers = ticket.subscribers.map(function (s) {
        return s._id
      })

      ticket.history = ticket.history.map(function (h) {
        const obj = {
          date: h.date,
          _id: h._id,
          action: h.action,
          description: h.description,
          owner: { ...h.owner }
        }
        obj.owner.role = h.owner.role._id
        return obj
      })

      ticket.owner.role = ticket.owner.role._id
    })

    return res.json({ success: true, tickets: results, count: results.length })
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message })
  }
}

apiTickets.getByGroup = async function (req, res) {
  const groupId = req.params.id
  if (!groupId) return res.status(400).json({ success: false, error: 'Invalid Group Id' })

  const limit = req.query.limit ? Number(req.query.limit) : 50
  const page = req.query.page ? Number(req.query.page) : 0

  const obj = {
    limit,
    page
  }

  try {
    const ticketSchema = require('../../../models/ticket')
    const { resolveVisibleGroups } = require('../../../helpers/visibleGroups')

    // This handler is mounted under v2 WITHOUT isAdmin, so any tickets:view
    // holder could otherwise read tickets — including internal notes — of ANY
    // group by id. Scope non-admins to their visible groups: a group they
    // cannot see → 403. Admins keep full access (the isAdmin-gated v1 route is
    // therefore unaffected, matching prior behaviour).
    if (!req.user.role.isAdmin) {
      const visible = (await resolveVisibleGroups(req.user)).map(g => g.toString())
      if (!visible.includes(groupId.toString())) {
        return res.status(403).json({ success: false, error: 'Forbidden' })
      }
    }

    const tickets = await ticketSchema.getTicketsWithObject([groupId], obj)

    // Strip internal notes for callers who lack the notes permission.
    if (!permissions.canThis(req.user.role, 'tickets:notes')) {
      tickets.forEach(function (ticket) {
        ticket.notes = []
      })
    }

    return res.json({ success: true, tickets, count: tickets.length })
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message })
  }
}

apiTickets.getCountByGroup = async function (req, res) {
  const groupId = req.params.id
  if (!groupId) return res.status(400).json({ success: false, error: 'Invalid Group Id' })
  if (req.query.type === undefined || req.query.value === undefined) { return res.status(400).json({ success: false, error: 'Invalid QueryString' }) }

  const type = req.query.type
  const value = req.query.value

  const ticketSchema = require('../../../models/ticket')

  const obj = {}

  try {
    switch (type.toLowerCase()) {
      case 'status':
        obj.status = [Number(value)]
        break
      case 'tickettype':
        obj.filter = {
          types: [value]
        }
        break
      default:
        return res.status(400).json({ success: false, error: 'Unsupported type query' })
    }

    const count = await ticketSchema.getCountWithObject([groupId], obj)
    return res.json({ success: true, count })
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message })
  }
}

/**
 * @api {get} /api/v1/tickets/search/?search={searchString} Get Tickets by Search String
 * @apiName search
 * @apiDescription Gets tickets via search string
 * @apiVersion 0.1.7
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/search/?search=searchString
 *
 * @apiSuccess {number} count Count of Tickets Array
 * @apiSuccess {array} tickets Tickets Array
 *
 * @apiError InvalidRequest The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
 {
     "error": "Invalid Ticket"
 }
 */
apiTickets.search = async function (req, res) {
  const searchString = req.query.search

  const ticketModel = require('../../../models/ticket')

  try {
    const grps = await v1VisibleGroupIds(req.user)

    const results = await ticketModel.getTicketsWithSearchString(grps, searchString)

    if (!permissions.canThis(req.user.role.role, 'tickets:notes')) {
      results.forEach(function (ticket) {
        ticket.notes = []
      })
    }

    return res.json({
      success: true,
      error: null,
      count: results.length,
      totalCount: results.length,
      tickets: [...results].sort((a, b) => a.uid - b.uid).reverse()
    })
  } catch (err) {
    return res.status(400).json({ success: false, error: 'Error - ' + err.message })
  }
}

/**
 * @api {post} /api/v1/tickets/create Create Ticket
 * @apiName createTicket
 * @apiDescription Creates a ticket with the given post data.
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiParamExample {json} Request-Example:
 * {
 *      "subject": "Subject",
 *      "issue": "Issue Exmaple",
 *      "owner": {OwnerId},
 *      "group": {GroupId},
 *      "type": {TypeId},
 *      "prioirty": {PriorityId},
 *      "tags": [{tagId}]
 * }
 *
 * @apiExample Example usage:
 * curl -X POST
 *      -H "Content-Type: application/json"
 *      -H "accesstoken: {accesstoken}"
 *      -d "{\"subject\":\"{subject}\",\"owner\":{ownerId}, group: \"{groupId}\", type: \"{typeId}\", issue: \"{issue}\", prioirty: \"{prioirty}\"}"
 *      -l http://localhost/api/v1/tickets/create
 *
 * @apiSuccess {boolean} success If the Request was a success
 * @apiSuccess {object} error Error, if occurred
 * @apiSuccess {object} ticket Saved Ticket Object
 *
 * @apiError InvalidPostData The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
        {
            "error": "Invalid Post Data"
        }
 */

apiTickets.create = async function (req, res) {
  const response = {}
  response.success = true

  const postData = req.body
  if (!(typeof postData === 'object' && postData !== null) || !postData.subject || !postData.issue) { return res.status(400).json({ success: false, error: 'Invalid Post Data' }) }
  if (!postData.group) {
    return res.status(400).json({ success: false, error: 'Invalid Post Data: group is required' })
  }

  const socketId = postData.socketId === undefined ? '' : postData.socketId

  if (postData.tags === undefined || postData.tags === null) {
    postData.tags = []
  } else if (!Array.isArray(postData.tags)) {
    postData.tags = [postData.tags]
  }

  try {
    const UserSchema = require('../../../models/user')
    const user = await UserSchema.findOne({ _id: req.user._id })

    const { resolveDefaultTicketStatus } = require('../../../helpers/defaultTicketStatus')
    const status = await resolveDefaultTicketStatus()
    if (!status) {
      response.success = false
      response.error = 'No default ticket status configured'
      return res.status(500).json(response)
    }

    if (user.deleted) {
      response.success = false
      response.error = 'Invalid User'
      return res.status(400).json(response)
    }

    // Verify the user is actually allowed to file into the requested group.
    // Mirrors the visibility logic used by ticketsV2.single and accountsApi.sessionUser
    // (and, via resolveVisibleGroups, includes the caller's own #privatetickets group).
    const { resolveVisibleGroups } = require('../../../helpers/visibleGroups')
    const allowedGroupIds = (await resolveVisibleGroups(req.user)).map(id => id.toString())
    if (!allowedGroupIds.includes(postData.group.toString())) {
      response.success = false
      response.error = 'Forbidden: group not accessible to this user'
      return res.status(403).json(response)
    }
    // #group-transfer-approval: non-admins only file into their own groups.
    const { canUseGroupDirectly } = require('../../../helpers/groupTransfer')
    if (!(await canUseGroupDirectly(req.user, postData.group.toString()))) {
      response.success = false
      response.error = 'Tickets können nur in eigenen Gruppen erstellt werden'
      return res.status(403).json(response)
    }

    const HistoryItem = {
      action: 'ticket:created',
      description: 'Ticket was created.',
      owner: req.user._id
    }

    const TicketSchema = require('../../../models/ticket')
    const ticket = new TicketSchema(postData)

    ticket.status = status._id

    // Owner override is a delegation feature exposed through the React
    // CreateTicketModal when the `allowAgentUserTickets:enable` setting
    // is on; only admins/agents may use it. Anyone else (or anyone with
    // the setting off) gets self-assigned, preventing the IDOR where any
    // caller could pin a ticket on an arbitrary user via the v1 body.
    const wantsOverride = postData.owner !== undefined &&
      postData.owner !== null &&
      postData.owner.toString() !== req.user._id.toString()
    if (wantsOverride) {
      const isPrivileged = req.user.role && (req.user.role.isAdmin || req.user.role.isAgent)
      const settingSchema = require('../../../models/setting')
      const allowSetting = await settingSchema.getSetting('allowAgentUserTickets:enable')
      const settingEnabled = !!(allowSetting && allowSetting.value === true)
      if (!isPrivileged || !settingEnabled) {
        response.success = false
        response.error = 'Forbidden: owner override not allowed'
        return res.status(403).json(response)
      }
      ticket.owner = postData.owner
    } else {
      ticket.owner = req.user._id
    }

    ticket.subject = sanitizeHtml(ticket.subject).trim()

    const marked = require('marked')
    let tIssue = ticket.issue
    tIssue = tIssue.replace(/(\r\n|\n\r|\r|\n)/g, '<br>')
    tIssue = sanitizeHtml(tIssue).trim()
    ticket.issue = xss(marked.parse(tIssue))
    ticket.history = [HistoryItem]
    ticket.subscribers = [user._id]

    // Assignees cast straight from the body must still be able to see the
    // ticket's group (same gate as the dedicated assign endpoints).
    const { assertUsersCanAccessGroup } = require('../../../helpers/visibleGroups')
    await assertUsersCanAccessGroup(
      [ticket.assignee, ...(ticket.additionalAssignees || [])],
      ticket.group
    )

    const t = await ticket.save()
    const tt = await t.populate('group owner priority')

    emitter.emit('ticket:created', {
      hostname: req.headers.host,
      socketId,
      ticket: tt
    })

    response.ticket = tt
    return res.json(response)
  } catch (err) {
    response.success = false
    response.error = err.error || err.message || err
    const statusCode = err.status || 400
    return res.status(statusCode).json(response)
  }
}

/**
 * @api {post} /api/v1/public/tickets/create Create Public Ticket
 * @apiName createPublicTicket
 * @apiDescription Creates a ticket with the given post data via public ticket submission. [Limited to Server Origin]
 * @apiVersion 0.1.7
 * @apiGroup Ticket
 *
 * @apiParamExample {json} Request-Example:
 * {
 *      "fullname": "Full Name",
 *      "email": "email@email.com",
 *      "subject": "Subject",
 *      "issue": "Issue Exmaple"
 * }
 *
 * @apiExample Example usage:
 * curl -X POST
 *      -H "Content-Type: application/json"
 *      -d "{\"fullname\":\"{fullname}\",\"email\":{email}, \"subject\": \"{subject}\", \"issue\": \"{issue}\"}"
 *      -l http://localhost/api/v1/public/tickets/create
 *
 * @apiSuccess {boolean} success If the Request was a success
 * @apiSuccess {object} error Error, if occurred
 * @apiSuccess {object} ticket Saved Ticket Object
 *
 * @apiError InvalidPostData The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
 {
     "error": "Invalid Post Data"
 }
 */
apiTickets.createPublicTicket = async function (req, res) {
  const Chance = require('chance')

  const chance = new Chance()
  const response = {}
  response.success = true
  const postData = req.body
  if (!(typeof postData === 'object' && postData !== null)) {
    return res.status(400).json({ success: false, error: 'Invalid Post Data' })
  }
  let plainTextPass

  const settingSchema = require('../../../models/setting')

  try {
    // getSetting returns the Setting document (or null when never configured).
    // The previous `!doc` check only blocked when the toggle had never been touched —
    // an admin disabling it via the UI saves a doc with value=false, which would still
    // be truthy and let public-ticket creation through.
    const allowPublicTickets = await settingSchema.getSetting('allowPublicTickets:enable')
    if (!allowPublicTickets || allowPublicTickets.value !== true) {
      winston.warn('Public ticket creation attempted while disabled!')
      throw new Error('Public ticket creation is disabled!')
    }

    const roleDefault = await settingSchema.getSetting('role:user:default')
    if (!roleDefault) {
      winston.error('No Default User Role Set. (Settings > Permissions > Default User Role)')
      throw new Error('No Default Role Set')
    }

    const UserSchema = require('../../../models/user')
    plainTextPass = chance.string({
      length: 6,
      pool: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz1234567890'
    })

    const sanitizedFullname = xss(postData.user.fullname)

    const user = new UserSchema({
      username: postData.user.email,
      password: plainTextPass,
      fullname: sanitizedFullname,
      email: postData.user.email,
      accessToken: chance.hash(),
      role: roleDefault.value
    })

    const savedUser = await user.save()

    // Group Creation
    const GroupSchema = require('../../../models/group')
    const group = new GroupSchema({
      name: savedUser.email,
      members: [savedUser._id],
      sendMailTo: [savedUser._id],
      public: true
    })

    const savedGroup = await group.save()

    const settingsSchema = require('../../../models/setting')
    const defaultType = await settingsSchema.getSettingByName('ticket:type:default')
    if (!defaultType || !defaultType.value) {
      throw new Error('Failed: Invalid Default Ticket Type.')
    }

    const TicketTypeSchema = require('../../../models/tickettype')
    const ticketType = await TicketTypeSchema.getType(defaultType.value)

    const { resolveDefaultTicketStatus: resolvePublicDefaultStatus } = require('../../../helpers/defaultTicketStatus')
    const ticketStatus = await resolvePublicDefaultStatus()
    if (!ticketStatus) {
      throw new Error('Failed: Invalid Default Ticket Status')
    }

    // Create Ticket
    const TicketSchema = require('../../../models/ticket')
    const HistoryItem = {
      action: 'ticket:created',
      description: 'Ticket was created.',
      owner: savedUser._id
    }
    const ticket = new TicketSchema({
      owner: savedUser._id,
      group: savedGroup._id,
      type: ticketType._id,
      status: ticketStatus._id,
      priority: ticketType.priorities[0]._id,
      subject: xss(sanitizeHtml(postData.ticket.subject).trim()),
      issue: xss(sanitizeHtml(postData.ticket.issue).trim()),
      history: [HistoryItem],
      subscribers: [savedUser._id]
    })

    const marked = require('marked')
    let tIssue = ticket.issue
    tIssue = tIssue.replace(/(\r\n|\n\r|\r|\n)/g, '<br>')
    tIssue = sanitizeHtml(tIssue).trim()
    ticket.issue = marked.parse(tIssue)
    ticket.issue = xss(ticket.issue)

    const savedTicket = await ticket.save()

    emitter.emit('ticket:created', {
      hostname: req.headers.host,
      socketId: '',
      ticket: savedTicket
    })

    delete savedUser.password
    savedUser.password = undefined

    return res.json({
      success: true,
      userData: { savedUser, chancepass: plainTextPass },
      ticket: savedTicket
    })
  } catch (err) {
    winston.debug(err)
    return res.status(400).json({ success: false, error: err.message })
  }
}

/**
 * @api {get} /api/v1/tickets/:uid Get Single Ticket
 * @apiName singleTicket
 * @apiDescription Gets a ticket with the given UID.
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/1000
 *
 * @apiSuccess {boolean} success If the Request was a success
 * @apiSuccess {object} error Error, if occurred
 * @apiSuccess {object} ticket Ticket Object
 *
 * @apiError InvalidRequest The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
 {
     "error": "Invalid Ticket"
 }
 */
apiTickets.single = async function (req, res) {
  const uid = req.params.uid
  if (uid === undefined) return res.status(200).json({ success: false, error: 'Invalid Ticket' })

  try {
    const ticketModel = require('../../../models/ticket')
    let ticket = await ticketModel.getTicketByUid(uid)

    if (ticket === undefined || ticket === null) {
      return res.status(200).json({ success: false, error: 'Invalid Ticket' })
    }

    // Same group gate as the v1 list/search below and ticketsV2.single.
    // Without it any tickets:view holder could read any ticket by uid,
    // across the Jugend/Stab boundary and including other users'
    // #privatetickets.
    const visible = (await v1VisibleGroupIds(req.user)).map(id => id.toString())
    const gid = ticket.group ? (ticket.group._id || ticket.group).toString() : null
    if (!gid || !visible.includes(gid)) {
      return res.status(403).json({ success: false, error: 'Forbidden' })
    }

    ticket = { ...ticket._doc }
    if (!permissions.canThis(req.user.role, 'tickets:notes')) {
      delete ticket.notes
    }

    return res.json({ success: true, ticket })
  } catch (err) {
    return res.send(err)
  }
}

/**
 * @api {put} /api/v1/tickets/:id Update Ticket
 * @apiName updateTicket
 * @apiDescription Updates ticket via given OID
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "Content-Type: application/json"
 *      -H "accesstoken: {accesstoken}"
 *      -X PUT -d "{\"status\": {status},\"group\": \"{group}\"}"
 *      -l http://localhost/api/v1/tickets/{id}
 *
 * @apiSuccess {boolean} success If the Request was a success
 * @apiSuccess {object} error Error, if occurred
 * @apiSuccess {object} ticket Updated Ticket Object
 *
 * @apiError InvalidRequest The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
 {
     "error": "Invalid Post Data"
 }
 */
apiTickets.update = async function (req, res) {
  const user = req.user
  if (user !== undefined && user !== null) {
    const permissions = require('../../../permissions')
    if (!permissions.canThis(user.role, 'tickets:update')) {
      return res.status(401).json({ success: false, error: 'Invalid Permissions' })
    }
    const oId = req.params.id
    const reqTicket = req.body
    if (oId === undefined) return res.status(400).json({ success: false, error: 'Invalid Ticket ObjectID.' })

    try {
      const ticketModel = require('../../../models/ticket')
      const ticket = await ticketModel.getTicketById(oId)
      if (!ticket) return res.status(400).json({ success: false, error: 'Unable to locate ticket. Aborting...' })

      // Field whitelist + history semantics live in the shared helper so the
      // v2 update endpoint persists exactly the same fields as this one.
      // It throws Error('Invalid dueDate') for unparsable dates, which the
      // catch below maps to the same 400 response as before, and a
      // statusCode=403 error for group moves the caller may not perform.
      const { applyTicketUpdate } = require('../ticketUpdateHelper')
      const { transferRequest } = await applyTicketUpdate(ticket, reqTicket, req.user)

      const savedTicket = await ticket.save()

      if (!permissions.canThis(user.role, 'tickets:notes')) {
        savedTicket.notes = []
      }

      // #group-transfer-approval: group move parked as a request (see v2).
      if (transferRequest) {
        return res.status(202).json({ success: true, error: null, ticket: savedTicket, transferRequest })
      }

      return res.json({
        success: true,
        error: null,
        ticket: savedTicket
      })
    } catch (err) {
      const status = err.statusCode === 403 || err.statusCode === 409 ? err.statusCode : 400
      return res.status(status).json({ success: false, error: err.message })
    }
  } else {
    return res.status(403).json({ success: false, error: 'Invalid Access Token' })
  }
}

/**
 * @api {put} /api/v1/tickets/:id/assignee Set Ticket Assignee
 * @apiName setTicketAssignee
 * @apiDescription Sets the assignee for a ticket
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 */
apiTickets.setAssignee = async function (req, res) {
  const user = req.user
  if (user === undefined || user === null) return res.status(401).json({ success: false, error: 'Invalid Access Token' })

  const oId = req.params.id
  const assigneeId = req.body.assignee

  if (oId === undefined) return res.status(400).json({ success: false, error: 'Invalid Ticket ObjectID.' })
  if (assigneeId === undefined || assigneeId === null || assigneeId === '') { return res.status(400).json({ success: false, error: 'Invalid Assignee Id' }) }

  try {
    const ticketModel = require('../../../models/ticket')
    const ticket = await ticketModel.getTicketById(oId)
    if (!ticket) return res.status(400).json({ success: false, error: 'Unable to locate ticket. Aborting...' })

    await ticket.setAssignee(user._id, assigneeId)
    const t = await ticket.save()

    if (!permissions.canThis(user.role, 'tickets:notes')) {
      t.notes = []
    }

    return res.json({ success: true, error: null, ticket: t })
  } catch (err) {
    return res.status(err.statusCode === 403 ? 403 : 400).json({ success: false, error: err.message || err })
  }
}

/**
 * @api {delete} /api/v1/tickets/:id/assignee Clear Ticket Assignee
 * @apiName clearTicketAssignee
 * @apiDescription Clears the assignee for a ticket
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 */
apiTickets.clearAssignee = async function (req, res) {
  const user = req.user
  if (user === undefined || user === null) return res.status(401).json({ success: false, error: 'Invalid Access Token' })

  const oId = req.params.id
  if (oId === undefined) return res.status(400).json({ success: false, error: 'Invalid Ticket ObjectID.' })

  try {
    const ticketModel = require('../../../models/ticket')
    const ticket = await ticketModel.getTicketById(oId)
    if (!ticket) return res.status(400).json({ success: false, error: 'Unable to locate ticket. Aborting...' })

    await ticket.clearAssignee(user._id)
    const t = await ticket.save()

    if (!permissions.canThis(user.role, 'tickets:notes')) {
      t.notes = []
    }

    return res.json({ success: true, error: null, ticket: t })
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || err })
  }
}

/**
 * @api {put} /api/v1/tickets/:id/additional-assignees Set Ticket Additional Assignees
 * @apiName setTicketAdditionalAssignees
 * @apiDescription Replaces the list of additional assignees for a ticket. An empty array clears the list.
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiParamExample {json} Request:
 * {
 *      "additionalAssignees": ["5eb6f3257b21c30fbbfd2cd6"]
 * }
 */
apiTickets.setAdditionalAssignees = async function (req, res) {
  const user = req.user
  if (user === undefined || user === null) return res.status(401).json({ success: false, error: 'Invalid Access Token' })

  const oId = req.params.id
  const additionalAssignees = req.body.additionalAssignees

  if (oId === undefined) return res.status(400).json({ success: false, error: 'Invalid Ticket ObjectID.' })
  if (!Array.isArray(additionalAssignees)) { return res.status(400).json({ success: false, error: 'Invalid Additional Assignees' }) }

  const mongoose = require('mongoose')
  const allValid = additionalAssignees.every(function (id) {
    return mongoose.Types.ObjectId.isValid(id)
  })

  if (!allValid) return res.status(400).json({ success: false, error: 'Invalid Additional Assignees' })

  try {
    const ticketModel = require('../../../models/ticket')
    const ticket = await ticketModel.getTicketById(oId)
    if (!ticket) return res.status(400).json({ success: false, error: 'Unable to locate ticket. Aborting...' })

    // De-duplicate and silently drop the primary assignee - primary stays primary
    const primaryId = ticket.assignee ? (ticket.assignee._id || ticket.assignee).toString() : null
    const userIds = [...new Set(additionalAssignees.map(String))].filter(function (id) {
      return id !== primaryId
    })

    const before = ticket.additionalAssignees.map(function (u) {
      return (u._id || u).toString()
    })
    const newlyAdded = userIds.filter(function (id) {
      return !before.includes(id)
    })

    await ticket.setAdditionalAssignees(user._id, userIds)

    // Subscriber/notification parity with the single-assignee path
    for (const id of newlyAdded) {
      ticket.addSubscriber(id)
    }

    const t = await ticket.save()
    await t.populate('additionalAssignees', 'username fullname email role image title')

    const notifyAssignee = require('../../../helpers/notifyAssignee')
    for (const id of newlyAdded) {
      emitter.emit('ticket:subscriber:update', { user: id, subscribe: true })
      await notifyAssignee(id, user._id, t)
    }

    if (!permissions.canThis(user.role, 'tickets:notes')) {
      t.notes = []
    }

    return res.json({ success: true, error: null, ticket: t })
  } catch (err) {
    return res.status(err.statusCode === 403 ? 403 : 400).json({ success: false, error: err.message || err })
  }
}

/**
 * @api {delete} /api/v1/tickets/:id Delete Ticket
 * @apiName deleteTicket
 * @apiDescription Deletes ticket via given OID
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -X DELETE -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/{id}
 *
 * @apiSuccess {boolean} success If the Request was a success
 * @apiSuccess {object} error Error, if occurred
 *
 * @apiError InvalidRequest The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
 {
     "error": "Invalid Post Data"
 }
 */
apiTickets.delete = async function (req, res) {
  const oId = req.params.id
  const user = req.user

  if (oId === undefined || user === undefined) { return res.status(400).json({ success: false, error: 'Invalid Post Data' }) }

  try {
    const ticketModel = require('../../../models/ticket')
    await ticketModel.softDelete(oId)
    await require('../../../helpers/groupTransfer').removeForTicket(oId)
    emitter.emit('ticket:deleted', oId)
    res.json({ success: true, error: null })
  } catch (err) {
    return res.status(400).json({ success: false, error: 'Invalid Post Data' })
  }
}

/**
 * @api {post} /api/v1/tickets/addcomment Add Comment
 * @apiName addComment
 * @apiDescription Adds comment to the given Ticket Id
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 * @apiExample Example usage:
 * curl -X POST
 *      -H "Content-Type: application/json"
 *      -H "accesstoken: {accesstoken}"
 *      -d "{\"comment\":\"{comment}\",\"owner\":{ownerId}, ticketId: \"{ticketId}\"}"
 *      -l http://localhost/api/v1/tickets/addcomment
 *
 * @apiParamExample {json} Request:
 * {
 *      "comment": "Comment Text",
 *      "owner": {OwnerId},
 *      "ticketid": {TicketId}
 * }
 *
 * @apiSuccess {boolean} success Successful
 * @apiSuccess {string} error Error if occurrred
 * @apiSuccess {object} ticket Ticket Object
 *
 * @apiError InvalidPostData The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
 {
     "error": "Invalid Post Data"
 }
 */
apiTickets.postComment = async function (req, res) {
  const commentJson = req.body
  let comment = commentJson.comment
  // Always derive ownership from the authenticated session — never trust client-supplied ownerId.
  // Previously a `commentJson.ownerId || req.user._id` fallback let any authenticated caller
  // post a comment (and matching history entry) attributed to an arbitrary user.
  const owner = req.user._id
  const ticketId = commentJson._id

  if (ticketId === undefined) return res.status(400).json({ success: false, error: 'Invalid Post Data' })

  try {
    const ticketModel = require('../../../models/ticket')
    const t = await ticketModel.getTicketById(ticketId)

    if (comment === undefined) return res.status(400).json({ success: false, error: 'Invalid Post Data' })

    const marked = require('marked')
    marked.setOptions({
      breaks: true
    })

    // Turn newlines into <br> before marked.parse so blank lines the user
    // typed survive — marked otherwise collapses any run of blank lines into a
    // single paragraph break (mirrors the ticket issue handling above).
    comment = comment.replace(/(\r\n|\n\r|\r|\n)/g, '<br>')
    comment = sanitizeHtml(comment).trim()

    const Comment = {
      owner,
      date: new Date(),
      comment: xss(marked.parse(comment))
    }

    t.updated = Date.now()
    t.comments.push(Comment)
    const HistoryItem = {
      action: 'ticket:comment:added',
      description: 'Comment was added',
      owner
    }
    t.history.push(HistoryItem)

    const tt = await t.save()

    if (!permissions.canThis(req.user.role, 'tickets:notes')) {
      tt.notes = []
    }

    emitter.emit('ticket:comment:added', tt, Comment, req.headers.host)

    return res.json({ success: true, error: null, ticket: tt })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

/**
 * @api {post} /api/v1/tickets/addnote Add Note
 * @apiName addInternalNote
 * @apiDescription Adds a note to the given Ticket Id
 * @apiVersion 0.1.10
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 * @apiExample Example usage:
 * curl -X POST
 *      -H "Content-Type: application/json"
 *      -H "accesstoken: {accesstoken}"
 *      -d "{\"note\":\"{note}\",\"owner\":{ownerId}, ticketId: \"{ticketId}\"}"
 *      -l http://localhost/api/v1/tickets/addnote
 *
 * @apiParamExample {json} Request:
 * {
 *      "note": "Note Text",
 *      "owner": {OwnerId},
 *      "ticketid": {TicketId}
 * }
 *
 * @apiSuccess {boolean} success Successful
 * @apiSuccess {string} error Error if occurrred
 * @apiSuccess {object} ticket Ticket Object
 *
 * @apiError InvalidPostData The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
 {
     "error": "Invalid Post Data"
 }
 */
apiTickets.postInternalNote = async function (req, res) {
  const payload = req.body
  if (payload.ticketid === undefined) return res.status(400).json({ success: false, error: 'Invalid Post Data' })

  try {
    const ticketModel = require('../../../models/ticket')
    const ticket = await ticketModel.getTicketById(payload.ticketid)

    if (payload.note === undefined) return res.status(400).json({ success: false, error: 'Invalid Post Data' })

    const marked = require('marked')
    // Same blank-line preservation as comments/issues: turn newlines into <br>
    // (and sanitize) before marked.parse so multi-line notes keep their empty
    // lines instead of collapsing.
    let noteText = payload.note.replace(/(\r\n|\n\r|\r|\n)/g, '<br>')
    noteText = sanitizeHtml(noteText).trim()
    const Note = {
      owner: payload.owner || req.user._id,
      date: new Date(),
      note: xss(marked.parse(noteText))
    }

    ticket.updated = Date.now()
    ticket.notes.push(Note)
    const HistoryItem = {
      action: 'ticket:note:added',
      description: 'Internal note was added',
      owner: payload.owner || req.user._id
    }
    ticket.history.push(HistoryItem)

    let savedTicket = await ticket.save()

    try {
      savedTicket = await ticketModel.populate(savedTicket, 'subscribers notes.owner history.owner')
    } catch (popErr) {
      // If populate fails, still return the ticket
    }

    emitter.emit('ticket:note:added', savedTicket, Note)

    return res.json({ success: true, ticket: savedTicket })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

/**
 * @api {get} /api/v1/tickets/types Get Ticket Types
 * @apiName getTicketTypes
 * @apiDescription Gets all available ticket types.
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/types
 *
 * @apiError InvalidRequest Invalid Post Data
 *
 */
apiTickets.getTypes = async function (req, res) {
  try {
    const ticketType = require('../../../models/tickettype')
    const types = await ticketType.getTypes()
    return res.json(types)
  } catch (err) {
    return res.status(400).json({ success: false, error: 'Invalid Post Data' })
  }
}

apiTickets.getType = async function (req, res) {
  const id = req.params.id
  if (!id) return res.status(400).json({ success: false, error: 'Invalid Type ID' })

  try {
    const ticketType = require('../../../models/tickettype')
    const type = await ticketType.getType(id)
    return res.json({ success: true, type })
  } catch (err) {
    return res.status(400).json({ success: false, error: 'Invalid Type ID' })
  }
}

/**
 * @api {post} /api/v1/tickets/types/create Create Ticket Type
 * @apiName createType
 * @apiDescription Creates a new ticket type
 * @apiVersion 0.1.10
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -X POST
 *      -H "accesstoken: {accesstoken}"
 *      -d "{\"name\": \"TypeName\"}"
 *      -l http://localhost/api/v1/tickets/types/create
 *
 * @apiSuccess {boolean} success Successfully?
 * @apiSuccess {Object} tickettype Returns the newly create ticket type
 *
 */
apiTickets.createType = async function (req, res) {
  const typeName = req.body.name
  const ticketTypeSchema = require('../../../models/tickettype')
  const ticketPrioritiesSchema = require('../../../models/ticketpriority')

  if (typeName === undefined || typeName.length < 3) { return res.status(400).json({ success: false, error: 'Invalid Type Name!' }) }

  try {
    let priorities = await ticketPrioritiesSchema.find({ default: true })
    priorities = [...priorities].sort((a, b) => (a.migrationNum || 0) - (b.migrationNum || 0))

    const ticketType = await ticketTypeSchema.create({ name: typeName, priorities })
    return res.json({ success: true, tickettype: ticketType })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

/**
 * @api {put} /api/v1/tickets/types/:id Update Ticket Type
 * @apiName updateType
 * @apiDescription Updates given ticket type
 * @apiVersion 0.1.10
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -X PUT -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/types/:id
 *
 * @apiSuccess {boolean} success Successfully?
 * @apiSuccess {object} tag Updated Ticket Type
 *
 */
apiTickets.updateType = async function (req, res) {
  const id = req.params.id

  const data = req.body

  const ticketTypeSchema = require('../../../models/tickettype')

  if (id === undefined || id === null || data === null || data === undefined) {
    return res.status(400).json({ success: false, error: 'Invalid Put Data' })
  }

  try {
    const type = await ticketTypeSchema.getType(id)
    type.name = data.name
    const t = await type.save()
    return res.json({ success: true, type: t })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.typeAddPriority = async function (req, res) {
  const id = req.params.id

  const data = req.body

  const ticketTypeSchema = require('../../../models/tickettype')

  if (!id || !data || !data.priority) {
    return res.status(400).json({ success: false, error: 'Invalid request data' })
  }

  try {
    let type = await ticketTypeSchema.getType(id)
    type = await type.addPriority(data.priority)
    const t = await type.save()
    const tt = await t.populate('priorities')
    return res.json({ success: true, type: tt })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.typeRemovePriority = async function (req, res) {
  const id = req.params.id

  const data = req.body

  const ticketTypeSchema = require('../../../models/tickettype')

  if (!id || !data || !data.priority) {
    return res.status(400).json({ success: false, error: 'Invalid request data' })
  }

  try {
    let type = await ticketTypeSchema.getType(id)
    type = await type.removePriority(data.priority)
    const t = await type.save()
    const tt = await t.populate('priorities')
    return res.json({ success: true, type: tt })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.typeAddStatus = async function (req, res) {
  const id = req.params.id

  const data = req.body

  const ticketTypeSchema = require('../../../models/tickettype')

  if (!id || !data || !data.status) {
    return res.status(400).json({ success: false, error: 'Invalid request data' })
  }

  try {
    let type = await ticketTypeSchema.getType(id)
    type = type.addStatus(data.status)
    const t = await type.save()
    const tt = await t.populate('statuses')
    return res.json({ success: true, type: tt })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.typeRemoveStatus = async function (req, res) {
  const id = req.params.id

  const data = req.body

  const ticketTypeSchema = require('../../../models/tickettype')

  if (!id || !data || !data.status) {
    return res.status(400).json({ success: false, error: 'Invalid request data' })
  }

  try {
    let type = await ticketTypeSchema.getType(id)
    type = type.removeStatus(data.status)
    const t = await type.save()
    const tt = await t.populate('statuses')
    return res.json({ success: true, type: tt })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

/**
 * @api {delete} /api/v1/tickets/types/:id Delete Ticket Type
 * @apiName deleteType
 * @apiDescription Deletes given ticket type
 * @apiVersion 0.1.10
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -X DELETE
 *      -H "accesstoken: {accesstoken}"
 *      -d "{\"newTypeId\": \"{ObjectId}\"}"
 *      -l http://localhost/api/v1/tickets/types/:id
 *
 * @apiSuccess {boolean} success Successfully?
 * @apiSuccess {number} updated Count of Tickets updated to new type
 *
 */
apiTickets.deleteType = async function (req, res) {
  const newTypeId = req.body.newTypeId
  const delTypeId = req.params.id

  if (newTypeId === undefined || delTypeId === undefined) {
    return res.status(400).json({ success: false, error: 'Invalid POST data.' })
  }

  const ticketTypeSchema = require('../../../models/tickettype')
  const ticketSchema = require('../../../models/ticket')
  const settingsSchema = require('../../../models/setting')

  try {
    const setting = await settingsSchema.getSettingByName('mailer:check:ticketype')
    if (setting && setting.value.toString().toLowerCase() === delTypeId.toString().toLowerCase()) {
      const err = new Error('Type currently "Default Ticket Type" for mailer check.')
      err.custom = true
      throw err
    }

    const result = await ticketSchema.updateType(delTypeId, newTypeId)

    const type = await ticketTypeSchema.getType(delTypeId)
    await type.deleteOne()

    return res.json({ success: true, updated: result.nModified })
  } catch (err) {
    return res.status(400).json({ success: false, error: err })
  }
}

apiTickets.createPriority = async function (req, res) {
  const data = req.body

  const pName = data.name
  const pOverdueIn = data.overdueIn
  const pHtmlColor = data.htmlColor

  if (!pName) {
    return res.status(400).json({ success: false, error: 'Invalid Request Data.' })
  }

  try {
    const TicketPrioritySchema = require('../../../models/ticketpriority')

    const P = new TicketPrioritySchema({
      name: pName,
      overdueIn: pOverdueIn,
      htmlColor: pHtmlColor
    })

    const savedPriority = await P.save()
    return res.json({ success: true, priority: savedPriority })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.getPriorities = async function (req, res) {
  try {
    const ticketPrioritySchema = require('../../../models/ticketpriority')
    let priorities = await ticketPrioritySchema.find({})
    priorities = [...priorities].sort((a, b) => (a.migrationNum || 0) - (b.migrationNum || 0) || (a.name || '').localeCompare(b.name || ''))
    return res.json({ success: true, priorities })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.updatePriority = async function (req, res) {
  const id = req.params.id

  const data = req.body

  if (id === undefined || id === null || data === null || data === undefined) {
    return res.status(400).json({ success: false, error: 'Invalid Request Data' })
  }

  try {
    const ticketPrioritySchema = require('../../../models/ticketpriority')
    const priority = await ticketPrioritySchema.findOne({ _id: id })

    if (data.name) {
      priority.name = data.name
    }
    if (data.htmlColor) {
      priority.htmlColor = data.htmlColor
    }
    if (data.overdueIn) {
      priority.overdueIn = data.overdueIn
    }

    const p = await priority.save()
    return res.json({ success: true, priority: p })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.createStatus = async function (req, res) {
  const data = req.body

  const pName = data.name
  const pHtmlColor = data.htmlColor

  if (!pName) {
    return res.status(400).json({ success: false, error: 'Invalid Request Data.' })
  }

  try {
    const TicketStatusSchema = require('../../../models/ticketStatus')

    const P = new TicketStatusSchema({
      name: pName,
      htmlColor: pHtmlColor
    })

    const savedPriority = await P.save()
    return res.json({ success: true, priority: savedPriority })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.getStatus = async function (req, res) {
  try {
    const ticketStatusSchema = require('../../../models/ticketStatus')
    let status = await ticketStatusSchema.find({})
    status = [...status].sort((a, b) => (a.order || 0) - (b.order || 0))
    return res.json({ success: true, status })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.updateStatus = async function (req, res) {
  const id = req.params.id
  const data = req.body

  if (id === undefined || id === null || data === null || data === undefined) {
    return res.status(400).json({ success: false, error: 'Invalid Request Data' })
  }

  try {
    const ticketStatusSchema = require('../../../models/ticketStatus')
    const status = await ticketStatusSchema.findOne({ _id: id })

    if (data.name) status.name = data.name
    if (data.htmlColor) status.htmlColor = data.htmlColor
    status.isResolved = data.isResolved
    status.isInProgress = data.isInProgress
    if (status.isResolved && status.isInProgress) status.isInProgress = false
    status.slatimer = data.slatimer

    const p = await status.save()
    return res.json({ success: true, status: p })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.updateStatusOrder = async function (req, res) {
  const data = req.body
  if (!data || !data.order) return res.status(400).json({ success: false, error: 'Invalid Post Data' })

  const order = data.order

  try {
    const ticketStatusSchema = require('../../../models/ticketStatus')
    const statuses = await ticketStatusSchema.find({})

    for (const item of statuses) {
      const idx = order.findIndex(id => item._id.toString() === id)
      item.order = idx
      await item.save()
    }

    return res.status(200).json({ success: true })
  } catch (err) {
    winston.debug(err)
    return res.status(500).json({ success: false, error: err })
  }
}

apiTickets.deleteStatus = async function (req, res) {
  const id = req.params.id
  const newStatusId = req.body.newStatusId
  if (!id || !newStatusId) {
    return res.status(400).json({ success: false, error: 'Invalid Request Data' })
  }

  try {
    const ticketSchema = require('../../../models/ticket')
    await ticketSchema.updateMany({ status: id }, { status: newStatusId })

    const ticketStatusSchema = require('../../../models/ticketStatus')
    const status = await ticketStatusSchema.findOne({ _id: id })
    if (status.isLocked) throw new Error(`Unable to delete default status: ${status.name}`)

    await status.deleteOne()

    return res.json({ success: true })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.deletePriority = async function (req, res) {
  const id = req.params.id

  const newPriority = req.body.newPriority

  if (!id || !newPriority) {
    return res.status(400).json({ success: false, error: 'Invalid Request Data' })
  }

  try {
    const ticketSchema = require('../../../models/ticket')
    await ticketSchema.updateMany({ priority: id }, { priority: newPriority })

    const ticketPrioritySchema = require('../../../models/ticketpriority')
    const priority = await ticketPrioritySchema.findOne({ _id: id })

    if (priority.default) {
      throw new Error('Unable to delete default priority: ' + priority.name)
    }

    await priority.deleteOne()

    return res.json({ success: true })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

/**
 * @api {get} /api/v1/tickets/stats Get Ticket Stats
 * @apiName getTicketStats
 * @apiDescription Gets cached ticket stats
 * @apiVersion 0.1.7
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/stats
 *
 * @apiError InvalidRequest Invalid Post Data
 *
 */
apiTickets.getTicketStats = async function (req, res) {
  let timespan = 30
  if (req.params.timespan) {
    timespan = parseInt(req.params.timespan)
  }

  const cache = global.cache

  if (cache === undefined) {
    return res.status(400).send('Ticket stats are still loading...')
  }

  const obj = {}

  switch (timespan) {
    case 30:
      obj.data = cache.get('tickets:overview:e30:graphData')
      obj.ticketCount = cache.get('tickets:overview:e30:ticketCount')
      obj.closedCount = cache.get('tickets:overview:e30:closedTickets')
      obj.ticketAvg = cache.get('tickets:overview:e30:responseTime')
      break
    case 60:
      obj.data = cache.get('tickets:overview:e60:graphData')
      obj.ticketCount = cache.get('tickets:overview:e60:ticketCount')
      obj.closedCount = cache.get('tickets:overview:e60:closedTickets')
      obj.ticketAvg = cache.get('tickets:overview:e60:responseTime')
      break
    case 90:
      obj.data = cache.get('tickets:overview:e90:graphData')
      obj.ticketCount = cache.get('tickets:overview:e90:ticketCount')
      obj.closedCount = cache.get('tickets:overview:e90:closedTickets')
      obj.ticketAvg = cache.get('tickets:overview:e90:responseTime')
      break
    case 180:
      obj.data = cache.get('tickets:overview:e180:graphData')
      obj.ticketCount = cache.get('tickets:overview:e180:ticketCount')
      obj.closedCount = cache.get('tickets:overview:e180:closedTickets')
      obj.ticketAvg = cache.get('tickets:overview:e180:responseTime')
      break
    case 365:
      obj.data = cache.get('tickets:overview:e365:graphData')
      obj.ticketCount = cache.get('tickets:overview:e365:ticketCount')
      obj.closedCount = cache.get('tickets:overview:e365:closedTickets')
      obj.ticketAvg = cache.get('tickets:overview:e365:responseTime')
      break
  }

  obj.mostRequester = cache.get('quickstats:mostRequester')
  obj.mostCommenter = cache.get('quickstats:mostCommenter')
  obj.mostAssignee = cache.get('quickstats:mostAssignee')
  obj.mostActiveTicket = cache.get('quickstats:mostActiveTicket')

  obj.lastUpdated = cache.get('tickets:overview:lastUpdated')

  try {
    const settingsUtil = require('../../../settings/settingsUtil')
    const context = await settingsUtil.getSettings()
    const tz = context.data.settings.timezone.value
    obj.lastUpdated = dayjs
      .utc(obj.lastUpdated)
      .tz(tz)
      .format('MM-DD-YYYY hh:mm:ssa')
  } catch (err) {
    // If settings fail, just return without timezone conversion
  }

  return res.send(obj)
}

function parseTicketStats (role, tickets, callback) {
  if (tickets.length === 0) return callback({ tickets, tags: {} })
  let t = []
  let tags = {}
  if (!permissions.canThis(role, 'tickets:notes')) {
    tickets.forEach(function (ticket) {
      ticket.notes = []
    })
  }

  tickets.forEach(function (ticket) {
    ticket.tags.forEach(function (tag) {
      t.push(tag.name)
    })

    t = t.slice(0, 10)
  })

  tags = t.reduce(function (acc, k) {
    acc[k] = (acc[k] || 0) + 1
    return acc
  }, {})
  tags = Object.fromEntries(
    Object.entries(tags).sort(([a], [b]) => a.localeCompare(b))
  )

  return callback({ tickets, tags })
}

/**
 * @api {get} /api/v1/tickets/stats/group/:group Get Ticket Stats For Group
 * @apiName getTicketStatsForGroup
 * @apiDescription Gets live ticket stats for given groupId
 * @apiVersion 0.1.7
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/stats/group/{groupid}
 *
 * @apiError InvalidRequest Invalid Post Data
 *
 */
apiTickets.getTicketStatsForGroup = async function (req, res) {
  const groupId = req.params.group
  if (groupId === 0) return res.status(200).json({ success: false, error: 'Please Select Group.' })
  if (groupId === undefined) return res.status(400).json({ success: false, error: 'Invalid Group Id.' })

  try {
    const ticketModel = require('../../../models/ticket')
    const data = {}
    let tags = {}

    const obj = { limit: 10000, page: 0 }
    let tickets = await ticketModel.getTicketsWithObject([groupId], obj)

    parseTicketStats(req.user.role, tickets, function (d) {
      tags = d.tags
    })

    if (tickets.length === 0) throw new Error('Group has no tickets to report.')

    const today = dayjs()
      .hour(23)
      .minute(59)
      .second(59)
    const r = {}
    r.ticketCount = tickets.length
    tickets = [...tickets].sort((a, b) => new Date(a.date) - new Date(b.date))
    r.recentTickets = tickets.slice(-5)
    r.closedTickets = tickets.filter(function (v) {
      return v.status === 3
    })

    const firstDate = dayjs(tickets[0].date).subtract(30, 'd')
    const diffDays = today.diff(firstDate, 'days')

    r.graphData = buildGraphData(tickets, diffDays)

    const avgObj = buildAvgResponse(tickets)
    if (avgObj !== undefined) {
      r.avgResponse = avgObj.avgResponse
    }

    data.ticketCount = r.ticketCount
    data.recentTickets = r.recentTickets
    data.closedCount = r.closedTickets.length
    data.graphData = r.graphData
    data.avgResponse = r.avgResponse
    data.tags = tags

    return res.json({ success: true, data })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message || err })
  }
}

/**
 * @api {get} /api/v1/tickets/stats/user/:user Get Ticket Stats For User
 * @apiName getTicketStatsForUser
 * @apiDescription Gets live ticket stats for given userId
 * @apiVersion 0.1.9
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/stats/user/{userid}
 *
 * @apiError InvalidRequest Invalid Post Data
 *
 */
apiTickets.getTicketStatsForUser = async function (req, res) {
  const userId = req.params.user
  if (userId === 0) return res.status(200).json({ success: false, error: 'Please Select User.' })
  if (userId === undefined) return res.status(400).json({ success: false, error: 'Invalid User Id.' })

  try {
    const ticketModel = require('../../../models/ticket')
    const data = {}
    let tags = {}

    let tickets = await ticketModel.getTicketsByRequester(userId)

    parseTicketStats(req.user.role, tickets, function (d) {
      tags = d.tags
    })

    if (tickets.length === 0) throw new Error('User has no tickets to report.')

    const today = dayjs()
      .hour(23)
      .minute(59)
      .second(59)
    const r = {}
    r.ticketCount = tickets.length
    tickets = [...tickets].sort((a, b) => new Date(a.date) - new Date(b.date))
    r.recentTickets = tickets.slice(-5)
    r.closedTickets = tickets.filter(function (v) {
      return v.status === 3
    })

    const firstDate = dayjs(tickets[0].date).subtract(30, 'd')
    const diffDays = today.diff(firstDate, 'days')

    r.graphData = buildGraphData(tickets, diffDays)

    const avgObj = buildAvgResponse(tickets)
    if (avgObj !== undefined) {
      r.avgResponse = avgObj.avgResponse
    }

    data.ticketCount = r.ticketCount
    data.recentTickets = r.recentTickets
    data.closedCount = r.closedTickets.length
    data.graphData = r.graphData
    data.avgResponse = r.avgResponse
    data.tags = tags

    return res.json({ success: true, data })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message || err })
  }
}

/**
 * @api {get} /api/v1/tickets/count/tags Get Tags Count
 * @apiName getTagCount
 * @apiDescription Gets cached count of all tags
 * @apiVersion 0.1.7
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/count/tags
 *
 * @apiError InvalidRequest Invalid Post Data
 *
 */
apiTickets.getTagCount = function (req, res) {
  const cache = global.cache
  let timespan = req.params.timespan
  if (timespan === undefined || Number.isNaN(timespan)) timespan = 0

  if (cache === undefined) {
    return res.status(400).send('Tag stats are still loading...')
  }

  const tags = cache.get('tags:' + timespan + ':usage')

  res.json({ success: true, tags })
}

/**
 * @api {get} /api/v1/tickets/count/topgroups/:timespan/:topNum Top Groups Count
 * @apiName getTopTicketGroups
 * @apiDescription Gets the group with the top ticket count and timespan
 * @apiVersion 0.1.7
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/count/topgroups/30/10
 *
 * @apiSuccess {array} items Array with Group name and Count
 *
 * @apiError InvalidPostData The data was invalid
 * @apiErrorExample
 *      HTTP/1.1 400 Bad Request
 {
     "error": "Invalid Request"
 }
 */
apiTickets.getTopTicketGroups = async function (req, res) {
  try {
    const ticketModel = require('../../../models/ticket')
    const top = req.params.top
    const timespan = req.params.timespan

    const items = await ticketModel.getTopTicketGroups(timespan, top)
    return res.json({ items })
  } catch (err) {
    return res.status(400).json({ error: 'Invalid Request' })
  }
}

/**
 * @api {delete} /api/v1/tickets/:tid/attachments/remove/:aid Remove Attachment
 * @apiName removeAttachment
 * @apiDescription Remove Attachemtn with given Attachment ID from given Ticket ID
 * @apiVersion 0.1.0
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -X DELETE -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/:tid/attachments/remove/:aid
 *
 * @apiSuccess {boolean} success Successfully?
 * @apiSuccess {object} ticket Ticket Object
 *
 * @apiError InvalidRequest Invalid Request
 * @apiError InvalidPermissions Invalid Permissions
 */
apiTickets.removeAttachment = async function (req, res) {
  const ticketId = req.params.tid
  const attachmentId = req.params.aid
  if (ticketId === undefined || attachmentId === undefined) { return res.status(400).json({ error: 'Invalid Attachment' }) }

  // Check user perm
  const user = req.user
  if (user === undefined) return res.status(400).json({ error: 'Invalid User Auth.' })

  const permissions = require('../../../permissions')
  if (!permissions.canThis(user.role, 'tickets:removeAttachment')) { return res.status(401).json({ error: 'Invalid Permissions' }) }

  try {
    const ticketModel = require('../../../models/ticket')
    let ticket = await ticketModel.getTicketById(ticketId)

    const a = await ticket.getAttachment(attachmentId)
    ticket = await ticket.removeAttachment(user._id, attachmentId)

    const fs = require('fs')
    const path = require('path')
    const dir = path.join(__dirname, '../../../../public', a.path)
    if (fs.existsSync(dir)) fs.unlinkSync(dir)

    const t = await ticket.save()
    res.json({ success: true, ticket: t })
  } catch (err) {
    return res.status(400).json({ error: 'Invalid Request.' })
  }
}

// Mime/extension allow-list shared between the legacy form upload and the
// new token-friendly endpoint below. Kept loose enough for THW field use
// (images, scans, office docs, audio memos) and strict enough to reject
// executables/HTML.
const ATTACHMENT_ALLOWED_MIME_PREFIXES = [
  'image/',
  'text/plain',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'application/x-zip-compressed',
  'application/zip',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]
const ATTACHMENT_ALLOWED_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.gif', '.webp', '.heic', '.heif',
  '.doc', '.docx', '.xlsx', '.xls',
  '.pdf', '.zip', '.rar', '.7z',
  '.mp3', '.wav', '.txt'
])

/**
 * @api {post} /api/v1/tickets/:tid/attachments Upload Attachment
 * @apiName uploadAttachment
 * @apiDescription Token-authenticated multipart upload. Images are
 *   transparently downscaled to max 2400 px / JPEG q=90 to keep server
 *   storage and bandwidth manageable; other allowed types (PDF, Office,
 *   ZIP, audio, text) are stored as-is. 25 MB pre-resize ceiling.
 *
 *   Unlike the legacy /tickets/uploadattachment route, this endpoint runs
 *   under `apiv1`/`apiv2Auth` middleware, so it does NOT require a session
 *   cookie or CSRF token — making it usable from the PWA / native clients.
 * @apiVersion 0.1.10
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken (or Bearer JWT on /api/v2)
 *
 * @apiSuccess {boolean} success
 * @apiSuccess {object}  ticket Updated ticket
 * @apiSuccess {object}  attachment Newly added attachment subdoc
 *
 * @apiError InvalidRequest        Ticket id missing or no file in body
 * @apiError InvalidPermissions    Caller lacks tickets:update
 * @apiError InvalidFileType       Mime/extension not in allow-list
 * @apiError FileTooLarge          Pre-resize size exceeds 25 MB
 */
// Builds the user-facing attachment name: keep the original base name (so the
// download is recognisable) but drop any directory parts / unsafe characters,
// and use the final extension (which may differ from the upload when an image
// was re-encoded to JPEG). The on-disk filename stays a random hash — only this
// display `name` carries the original.
function buildAttachmentDisplayName (originalName, finalExt) {
  const path = require('path')
  let base = path.basename(originalName || '', path.extname(originalName || ''))
  // Strip control chars and characters that are illegal in filenames / risky in
  // a display context. `name` is rendered as text in the clients, never used to
  // build a filesystem path (that's the hashed storedName), so this is belt-and-braces.
  base = base.replace(/[<>:"/\\|?*]/g, '').trim()
  if (!base) base = 'attachment'
  if (base.length > 120) base = base.slice(0, 120)
  return base + finalExt
}

apiTickets.uploadAttachment = function (req, res) {
  const ticketId = req.params.tid
  if (!ticketId) return res.status(400).json({ success: false, error: 'Invalid Ticket Id' })

  const user = req.user
  if (!user) return res.status(401).json({ success: false, error: 'Invalid User Auth.' })
  if (!permissions.canThis(user.role, 'tickets:update')) {
    return res.status(401).json({ success: false, error: 'Invalid Permissions' })
  }

  const Busboy = require('busboy')
  const path = require('path')
  // 25 MB pre-resize ceiling. Images get downscaled server-side, so the
  // final on-disk size for a phone photo lands well under 2 MB. Non-image
  // attachments hit this limit directly.
  const MAX_BYTES = 25 * 1024 * 1024
  let busboy
  try {
    busboy = Busboy({
      headers: req.headers,
      limits: { files: 1, fileSize: MAX_BYTES }
    })
  } catch (_err) {
    // Wrong content-type (e.g. JSON instead of multipart/form-data) makes
    // Busboy throw during construction — surface that as a clean 400.
    return res.status(400).json({ success: false, error: 'Expected multipart/form-data' })
  }

  let error = null
  let uploadedMime = null
  let uploadedExt = null
  let uploadedName = ''
  const chunks = []
  let truncated = false

  busboy.on('file', function (_name, file, info) {
    const filename = info.filename || ''
    const mimetype = info.mimeType || ''
    const ext = path.extname(filename).toLowerCase()

    const mimeOk = ATTACHMENT_ALLOWED_MIME_PREFIXES.some(p => mimetype.indexOf(p) === 0)
    const extOk = ATTACHMENT_ALLOWED_EXTS.has(ext)
    if (!mimeOk || !extOk) {
      error = { status: 400, message: 'Invalid File Type' }
      return file.resume()
    }

    uploadedMime = mimetype
    uploadedExt = ext
    uploadedName = filename

    file.on('limit', function () {
      truncated = true
      error = { status: 400, message: 'File too large (max 25 MB)' }
    })

    file.on('data', function (chunk) {
      if (error) return
      chunks.push(chunk)
    })
  })

  busboy.on('finish', async function () {
    if (error || truncated) {
      return res.status(error?.status || 400).json({ success: false, error: error?.message || 'Upload failed' })
    }
    if (!uploadedMime || chunks.length === 0) {
      return res.status(400).json({ success: false, error: 'No file in request' })
    }

    let buffer = Buffer.concat(chunks)
    // Free the chunks array eagerly — buffer is the single owner now.
    chunks.length = 0

    let finalExt = uploadedExt
    let finalMime = uploadedMime

    // Image resize: only for bitmap images, never for GIFs (would drop the
    // animation) or for non-image types. sharp honours EXIF orientation
    // and only downscales (`withoutEnlargement`).
    if (uploadedMime.startsWith('image/') && uploadedMime !== 'image/gif') {
      try {
        const sharp = require('sharp')
        buffer = await sharp(buffer, { failOn: 'none' })
          .rotate()
          .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 90, mozjpeg: true })
          .toBuffer()
        finalExt = '.jpg'
        finalMime = 'image/jpeg'
      } catch (err) {
        // Resize failure (e.g. corrupt EXIF on a HEIC) falls back to the
        // original buffer so the user still gets *some* upload.
        winston.warn('Image resize failed, storing original: ' + err.message)
      }
    }

    try {
      const fs = require('fs-extra')
      const Chance = require('chance')
      const chance = new Chance()

      const ticketModel = require('../../../models/ticket')
      const ticket = await ticketModel.getTicketById(ticketId)
      if (!ticket) return res.status(404).json({ success: false, error: 'Ticket not found' })

      const savePath = path.join(__dirname, '../../../../public/uploads/tickets', ticketId)
      fs.ensureDirSync(savePath)

      const storedName = chance.hash({ length: 16 }) + finalExt
      const filePath = path.join(savePath, 'attachment_' + storedName)
      fs.writeFileSync(filePath, buffer)

      // The file is stored on disk under the random `storedName` (uniqueness +
      // no path-traversal risk), but the attachment's display `name` keeps the
      // user's original filename so it stays recognisable in the clients.
      const displayName = buildAttachmentDisplayName(uploadedName, finalExt)

      ticket.attachments.push({
        owner: user._id,
        name: displayName,
        path: '/uploads/tickets/' + ticketId + '/attachment_' + storedName,
        type: finalMime,
        size: buffer.length
      })
      ticket.history.push({
        action: 'ticket:added:attachment',
        description: 'Attachment ' + displayName + ' was added.',
        owner: user._id
      })
      ticket.updated = Date.now()
      const t = await ticket.save()
      const newAttachment = t.attachments[t.attachments.length - 1]

      return res.json({ success: true, ticket: t, attachment: newAttachment })
    } catch (err) {
      winston.warn(err)
      return res.status(500).json({ success: false, error: err.message })
    }
  })

  req.pipe(busboy)
}

/**
 * @api {put} /api/v1/tickets/:id/subscribe Subscribe/Unsubscribe
 * @apiName subscribeTicket
 * @apiDescription Subscribe/Unsubscribe user to the given ticket OID
 * @apiVersion 0.1.4
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "Content-Type: application/json" -H "accesstoken: {accesstoken}" -X PUT -d "{\"user\": {user},\"subscribe\": {boolean}}" -l http://localhost/api/v1/tickets/{id}
 *
 * @apiParamExample {json} Request-Example:
   {
       "user": {user},
       "subscribe": {boolean}
   }
 *
 * @apiSuccess {boolean} success Successfully?
 *
 * @apiError InvalidPostData Invalid Post Data
 */
apiTickets.subscribe = async function (req, res) {
  const ticketId = req.params.id
  const data = req.body
  if (data.user === undefined || data.subscribe === undefined) { return res.status(400).json({ error: 'Invalid Post Data.' }) }

  if (data.user.toString() !== req.user._id.toString()) return res.status(401).json({ error: 'Unauthorized!' })

  try {
    const ticketModel = require('../../../models/ticket')
    const ticket = await ticketModel.getTicketById(ticketId)

    const userFound = await require('../../../models/user').find({ _id: data.user })
    if (!userFound) throw new Error('Unauthorized!')

    if (data.subscribe) {
      await ticket.addSubscriber(data.user)
    } else {
      await ticket.removeSubscriber(data.user)
    }

    const savedTicket = await ticket.save()
    emitter.emit('ticket:subscriber:update', savedTicket)
    res.json({ success: true, ticket: savedTicket })
  } catch (err) {
    winston.warn(err)
    return res.status(401).json({ error: 'Unauthorized!' })
  }
}

/**
 * @api {get} /api/v1/tickets/tags Get Ticket Tags
 * @apiName getTags
 * @apiDescription Gets all ticket tags
 * @apiVersion 0.1.6
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged-in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/tags
 *
 * @apiSuccess {boolean} success Successfully?
 * @apiSuccess {boolean} tags Array of Tags
 *
 */
apiTickets.getTags = async function (req, res) {
  try {
    const tagSchema = require('../../../models/tag')
    const tags = await tagSchema.getTags()

    tags.forEach(function (item) {
      item.__v = undefined
    })

    res.json({ success: true, tags })
  } catch (err) {
    return res.status(400).json({ success: false, error: err })
  }
}

/**
 * @api {get} /api/v1/tickets/overdue Get Overdue Tickets
 * @apiName getOverdue
 * @apiDescription Gets current overdue tickets
 * @apiVersion 0.1.9
 * @apiGroup Ticket
 * @apiHeader {string} accesstoken The access token for the logged in user
 *
 * @apiExample Example usage:
 * curl -H "accesstoken: {accesstoken}" -l http://localhost/api/v1/tickets/overdue
 *
 * @apiSuccess {boolean} success Successfully?
 *
 */
apiTickets.getOverdue = async function (req, res) {
  try {
    const settingSchema = require('../../../models/setting')
    const setting = await settingSchema.getSettingByName('showOverdueTickets:enable')

    if (setting !== null && setting.value === false) {
      return res.json({
        success: true,
        error: 'Show Overdue currently disabled.'
      })
    }

    const ticketSchema = require('../../../models/ticket')
    const { resolveVisibleGroups } = require('../../../helpers/visibleGroups')

    const groupIds = await resolveVisibleGroups(req.user)

    const tickets = await ticketSchema.getOverdue(groupIds)
    const sorted = [...tickets].sort((a, b) => a.uid - b.uid).reverse()

    return res.json({ success: true, tickets: sorted })
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
}

apiTickets.getDeletedTickets = async function (req, res) {
  try {
    const ticketSchema = require('../../../models/ticket')
    const tickets = await ticketSchema.getDeleted()
    return res.json({ success: true, count: tickets.length, deletedTickets: tickets })
  } catch (err) {
    return res.status(500).json({ success: false, error: err })
  }
}

apiTickets.restoreDeleted = async function (req, res) {
  const postData = req.body
  if (!postData || !postData._id) return res.status(400).json({ success: false, error: 'Invalid Post Data' })

  try {
    const ticketSchema = require('../../../models/ticket')
    await ticketSchema.restoreDeleted(postData._id)
    return res.json({ success: true })
  } catch (err) {
    return res.status(500).json({ success: false, error: err })
  }
}

module.exports = apiTickets

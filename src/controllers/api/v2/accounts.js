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
 *  Updated:    4/8/19 1:00 AM
 *  Copyright (c) 2014-2019. All rights reserved.
 */

const crypto = require('crypto')
const winston = require('../../../logger')
const accountGuard = require('../../../helpers/accountGuard')
const Chance = require('chance')
const accountTokens = require('../../../helpers/accountTokens')
const apiUtil = require('../apiUtils')
const User = require('../../../models/user')
const Group = require('../../../models/group')
const Team = require('../../../models/team')
const Department = require('../../../models/department')
const { mergeOwnPrivateGroup } = require('../../../helpers/visibleGroups')
const passwordComplexity = require('../../../settings/passwordComplexity')

const accountsApi = {}

accountsApi.sessionUser = async (req, res) => {
  if (!req.user) return apiUtil.sendApiError(res, 500, 'Invalid User')

  try {
    const dbUser = await User.findOne({ _id: req.user._id })
    if (!dbUser) return apiUtil.sendApiError(res, 404, 'Invalid User')

    let groups = []
    if (dbUser.role.isAdmin || dbUser.role.isAgent) groups = await Department.getDepartmentGroupsOfUser(dbUser._id)
    else groups = await Group.getAllGroupsOfUser(dbUser._id)
    // #privatetickets — an agent/admin's own private group is in no department.
    groups = await mergeOwnPrivateGroup(groups, dbUser._id)

    groups = groups.map(g => {
      return g._id
    })

    const clonedUser = { ...dbUser._doc }
    delete clonedUser.__v
    delete clonedUser.iOSDeviceTokens
    delete clonedUser.deleted
    clonedUser.groups = groups

    return res.json(clonedUser)
  } catch (error) {
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

// DSGVO Art. 15 data export — returns everything stored about the
// AUTHENTICATED user as a single human-readable JSON document. The user id
// is taken exclusively from `req.user._id` (set by apiv2Auth); no id from
// query/params/body is ever consulted, so a user can never export someone
// else's data (IDOR-safe by construction). All refs are resolved to plain
// names so a layperson can read the file without knowing ObjectIds.
//
// This endpoint deliberately does NOT use apiUtil.sendApiSuccess: the JSON
// body IS the deliverable file the browser should save, so wrapping it in
// the `{ success: true, ... }` API envelope would leak transport plumbing
// into the user's personal data export. Errors still go through
// sendApiError so clients get the familiar shape on failure.
accountsApi.exportMyData = async (req, res) => {
  if (!req.user || !req.user._id) return apiUtil.sendApiError(res, 401, 'Invalid Request')

  try {
    const Ticket = require('../../../models/ticket')
    const userId = req.user._id

    const dbUser = await User.findOne({ _id: userId })
      .select('username fullname email title workNumber mobileNumber role favoriteTicketUids')
      .populate('role', 'name')
      .lean()
    if (!dbUser) return apiUtil.sendApiError(res, 404, 'Invalid User')

    const profile = {
      fullname: dbUser.fullname,
      username: dbUser.username,
      email: dbUser.email,
      title: dbUser.title || null,
      workNumber: dbUser.workNumber || null,
      mobileNumber: dbUser.mobileNumber || null,
      role: dbUser.role ? dbUser.role.name : null,
      // The schema has no createdAt field — the ObjectId carries the
      // creation timestamp, so derive it from there.
      createdAt: dbUser._id.getTimestamp()
    }

    // (b) Tickets the user opened. Soft-deleted tickets are still stored
    // data about the user, so they are included — DSGVO asks for what is
    // stored, not what is visible in the UI.
    const ownedTickets = await Ticket.find({ owner: userId })
      .select('uid subject issue status type priority group date updated closedDate dueDate tags checklist deleted')
      .populate([
        { path: 'status', select: 'name' },
        { path: 'type', select: 'name' },
        { path: 'priority', select: 'name' },
        { path: 'group', select: 'name' },
        { path: 'tags', select: 'name' }
      ])
      .sort({ uid: 1 })
      .lean()

    const tickets = ownedTickets.map(t => ({
      uid: t.uid,
      subject: t.subject,
      issue: t.issue,
      status: t.status ? t.status.name : null,
      type: t.type ? t.type.name : null,
      priority: t.priority ? t.priority.name : null,
      group: t.group ? t.group.name : null,
      dueDate: t.dueDate || null,
      createdAt: t.date,
      updatedAt: t.updated || null,
      closedDate: t.closedDate || null,
      deleted: t.deleted === true,
      tags: (t.tags || []).map(tag => tag.name),
      checklist: (t.checklist || []).map(item => ({
        title: item.title,
        completed: item.completed === true,
        completedAt: item.completedAt || null
      }))
    }))

    // (c)+(d)+(e) Own comments, notes and uploaded attachments — including
    // those on OTHER users' tickets. One query fetches every ticket the
    // user contributed to; the subdocuments are filtered by owner in JS.
    const contributedTickets = await Ticket.find({
      $or: [{ 'comments.owner': userId }, { 'notes.owner': userId }, { 'attachments.owner': userId }]
    })
      .select('uid subject comments notes attachments')
      .lean()

    const comments = []
    const notes = []
    const attachments = []
    const uid = String(userId)
    for (const t of contributedTickets) {
      const context = { ticketUid: t.uid, ticketSubject: t.subject }
      for (const c of t.comments || []) {
        if (c.owner && String(c.owner) === uid) comments.push({ ...context, date: c.date, comment: c.comment })
      }
      for (const n of t.notes || []) {
        if (n.owner && String(n.owner) === uid) notes.push({ ...context, date: n.date, note: n.note })
      }
      for (const a of t.attachments || []) {
        if (a.owner && String(a.owner) === uid) attachments.push({ ...context, date: a.date, filename: a.name })
      }
    }

    const exportDoc = {
      exportedAt: new Date(),
      description:
        'Datenexport gemäß Art. 15 DSGVO — alle zu Ihrem Benutzerkonto gespeicherten personenbezogenen Daten.',
      profile,
      tickets,
      favoriteTicketUids: dbUser.favoriteTicketUids || [],
      comments,
      notes,
      attachments
    }

    const datestamp = new Date().toISOString().substring(0, 10)
    res.setHeader('Content-Disposition', `attachment; filename="datenexport-${dbUser.username}-${datestamp}.json"`)
    return res.json(exportDoc)
  } catch (error) {
    winston.warn(error)
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

// Ticket favorites ("Favoriten"): a per-user list of ticket uids, stored on
// the user so it follows them across devices. Only the caller's OWN list is
// ever read or written (req.user._id), and a ticket can only be starred if
// the caller may see it.
const MAX_FAVORITES = 500

function parseTicketUid (raw) {
  const uid = Number(raw)
  return Number.isInteger(uid) && uid > 0 ? uid : null
}

async function ownFavorites (userId) {
  const dbUser = await User.findOne({ _id: userId }).select('favoriteTicketUids').lean()
  return dbUser && Array.isArray(dbUser.favoriteTicketUids) ? dbUser.favoriteTicketUids : []
}

// E-mail notification preferences of the signed-in user. mailEnabled tells
// the PWA whether the server can send mail at all (else it hides the switches).
async function ownNotificationSettings (userId) {
  const { emailPrefs } = require('../../../mailer/notificationMail')
  const mailer = require('../../../mailer')
  const user = await User.findById(userId).select('preferences.emailNotifications').lean()
  return { email: emailPrefs(user), mailEnabled: await mailer.isEnabled() }
}

accountsApi.getNotificationSettings = async (req, res) => {
  if (!req.user || !req.user._id) return apiUtil.sendApiError(res, 401, 'Invalid Request')

  try {
    return apiUtil.sendApiSuccess(res, await ownNotificationSettings(req.user._id))
  } catch (error) {
    winston.warn(error)
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

accountsApi.updateNotificationSettings = async (req, res) => {
  if (!req.user || !req.user._id) return apiUtil.sendApiError(res, 401, 'Invalid Request')

  const email = req.body && req.body.email
  if (!email || typeof email !== 'object') return apiUtil.sendApiError(res, 400, 'Invalid Request')

  const $set = {}
  for (const key of ['personal', 'newTickets']) {
    if (email[key] === undefined) continue
    if (typeof email[key] !== 'boolean') return apiUtil.sendApiError(res, 400, 'Invalid value for ' + key)
    $set['preferences.emailNotifications.' + key] = email[key]
  }
  if (Object.keys($set).length === 0) return apiUtil.sendApiError(res, 400, 'Nothing to update')

  try {
    await User.updateOne({ _id: req.user._id }, { $set })
    return apiUtil.sendApiSuccess(res, await ownNotificationSettings(req.user._id))
  } catch (error) {
    winston.warn(error)
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

accountsApi.getFavorites = async (req, res) => {
  if (!req.user || !req.user._id) return apiUtil.sendApiError(res, 401, 'Invalid Request')

  try {
    return apiUtil.sendApiSuccess(res, { favorites: await ownFavorites(req.user._id) })
  } catch (error) {
    winston.warn(error)
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

accountsApi.addFavorite = async (req, res) => {
  if (!req.user || !req.user._id) return apiUtil.sendApiError(res, 401, 'Invalid Request')
  const uid = parseTicketUid(req.params.uid)
  if (uid === null) return apiUtil.sendApiError(res, 400, 'Invalid ticket uid')

  try {
    const Ticket = require('../../../models/ticket')
    const ticket = await Ticket.getTicketByUid(uid)
    if (!ticket || ticket.deleted) return apiUtil.sendApiError(res, 404, 'Ticket not found')

    const { assertTicketGroupVisible } = require('../../../helpers/visibleGroups')
    try {
      await assertTicketGroupVisible(req.user, ticket)
    } catch (forbidden) {
      return apiUtil.sendApiError(res, 403, 'Forbidden')
    }

    const current = await ownFavorites(req.user._id)
    if (!current.includes(uid) && current.length >= MAX_FAVORITES) {
      return apiUtil.sendApiError(res, 400, 'Too many favorites')
    }

    await User.updateOne({ _id: req.user._id }, { $addToSet: { favoriteTicketUids: uid } })
    return apiUtil.sendApiSuccess(res, { favorites: await ownFavorites(req.user._id) })
  } catch (error) {
    winston.warn(error)
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

accountsApi.removeFavorite = async (req, res) => {
  if (!req.user || !req.user._id) return apiUtil.sendApiError(res, 401, 'Invalid Request')
  const uid = parseTicketUid(req.params.uid)
  if (uid === null) return apiUtil.sendApiError(res, 400, 'Invalid ticket uid')

  try {
    // No visibility check: removing an entry from your own list is always
    // allowed, also for a ticket that has since moved out of your groups.
    await User.updateOne({ _id: req.user._id }, { $pull: { favoriteTicketUids: uid } })
    return apiUtil.sendApiSuccess(res, { favorites: await ownFavorites(req.user._id) })
  } catch (error) {
    winston.warn(error)
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

// #privatetickets — idempotent "enable private ticket space" for the
// Settings toggle. No extra grant needed: every authenticated user may
// create their OWN hidden group.
accountsApi.enablePrivateGroup = async (req, res) => {
  if (!req.user || !req.user._id) return apiUtil.sendApiError(res, 401, 'Invalid Request')

  try {
    const dbUser = await User.findOne({ _id: req.user._id })
    if (!dbUser || dbUser.deleted) return apiUtil.sendApiError(res, 400, 'Invalid User')

    const group = await Group.getOrCreatePrivateGroup(dbUser)
    return apiUtil.sendApiSuccess(res, { group })
  } catch (error) {
    winston.warn(error)
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

accountsApi.create = async function (req, res) {
  const postData = req.body
  if (!postData) return apiUtil.sendApiError_InvalidPostData(res)

  let savedId = null
  const chance = new Chance()

  // #invite: with sendInvite the admin sets no password. The account gets
  // an unusable random one and stays "invitation pending" (login refused)
  // until the user picks a password via the 7-day link.
  const sendInvite = postData.sendInvite === true
  let invite = null

  try {
    if (!sendInvite) {
      if (!postData.password || !postData.passwordConfirm) throw new Error('Password length is too short.')

      // SETTINGS
      const SettingsUtil = require('../../../settings/settingsUtil')
      const settingsContent = await SettingsUtil.getSettings()
      const settings = settingsContent.data.settings
      const passwordComplexityEnabled = settings.accountsPasswordComplexity.value

      if (passwordComplexityEnabled && !passwordComplexity.validate(postData.password)) { throw new Error('Password does not meet requirements') }
    }

    let user = new User({
      username: postData.username,
      email: postData.email,
      password: sendInvite ? crypto.randomBytes(48).toString('base64') : postData.password,
      fullname: postData.fullname,
      title: postData.title,
      role: await accountGuard.roleForNewAccount(req.user, postData.role),
      accessToken: chance.hash()
    })
    if (sendInvite) invite = await accountTokens.issueInvite(user)
    await user.save()

    if (invite) {
      const mailed = await accountTokens.sendLinkMail({
        user,
        template: 'invite',
        subjectKey: 'accountInvite',
        url: invite.url,
        expires: invite.expires
      })
      invite = { url: invite.url, expires: invite.expires, mailed }
    }

    savedId = user._id

    const userPopulated = await user.populate('role')

    let groups = []
    if (postData.groups) {
      groups = await Group.getGroups(postData.groups)
      for (const group of groups) {
        await group.addMember(savedId)
        await group.save()
      }
    }

    let teams = []
    if (postData.teams) {
      const dbTeams = await Team.getTeamsByIds(postData.teams)
      for (const team of dbTeams) {
        await team.addMember(savedId)
        await team.save()
      }

      teams = dbTeams
    }

    const departments = await Department.getUserDepartments(savedId)
    user = userPopulated.toJSON()
    user.groups = groups.map(g => {
      return { _id: g._id, name: g.name }
    })

    if ((user.role.isAgent || user.role.isAdmin) && teams.length > 0) {
      user.teams = teams.map(t => {
        return { _id: t._id, name: t.name }
      })

      user.departments = departments.map(d => {
        return { _id: d._id, name: d.name }
      })
    }

    // invite.url is returned so the admin can pass the link on by hand
    // when no mail went out (mailer disabled, or an address that bounces).
    return apiUtil.sendApiSuccess(res, invite ? { account: user, invite } : { account: user })
  } catch (e) {
    winston.warn(e)
    return apiUtil.sendApiError(res, 500, e.message)
  }
}

// POST /api/v2/accounts/:username/invite (#invite)
// Issues a fresh 7-day invitation link (the old one stops working) for an
// account that has not accepted yet, and mails it.
accountsApi.resendInvite = async function (req, res) {
  try {
    const user = await User.findOne({ username: String(req.params.username).toLowerCase(), deleted: false })
    if (!user) return apiUtil.sendApiError(res, 404, 'Invalid Account')
    const refusal = accountGuard.refuseChange(req.user, user)
    if (refusal) return apiUtil.sendApiError(res, 403, refusal)
    if (!user.invitePending) return apiUtil.sendApiError(res, 400, 'Account has already accepted its invitation')

    const invite = await accountTokens.issueInvite(user)
    await user.save()
    const mailed = await accountTokens.sendLinkMail({
      user,
      template: 'invite',
      subjectKey: 'accountInvite',
      url: invite.url,
      expires: invite.expires
    })
    return apiUtil.sendApiSuccess(res, { invite: { url: invite.url, expires: invite.expires, mailed } })
  } catch (e) {
    winston.warn(e)
    return apiUtil.sendApiError(res, 500, e.message)
  }
}

accountsApi.get = async function (req, res) {
  const query = req.query
  const type = query.type || 'customers'
  const limit = query.limit ? Number(query.limit) : 25
  const page = query.page ? Number(query.page) : 0

  const obj = {
    limit: limit === -1 ? 999999 : limit,
    page,
    showDeleted: query.showDeleted && query.showDeleted === 'true'
  }

  try {
    switch (type) {
      case 'all': {
        const accounts = await User.getUserWithObject(obj)
        return apiUtil.sendApiSuccess(res, { accounts, count: accounts.length })
      }
      case 'customers': {
        const accounts = await User.getCustomers(obj)
        const resAccounts = []
        for (const account of accounts) {
          const groups = await Group.getAllGroupsOfUser(account._id)
          const a = account.toObject()
          a.groups = groups.map(function (group) {
            return { name: group.name, _id: group._id }
          })
          // Include team memberships so the edit-account UI can show legacy
          // team assignments (from before public signup stopped auto-adding
          // every new user to every team — PR #80). Without this, admins
          // promoting a customer to agent never see the stale OV-Stab-style
          // memberships and perceive them as "auto-assigned on role change".
          const teams = await Team.getTeamsOfUser(account._id)
          a.teams = teams.map(function (team) {
            return { name: team.name, _id: team._id }
          })
          resAccounts.push(a)
        }
        return apiUtil.sendApiSuccess(res, { accounts: resAccounts, count: resAccounts.length })
      }
      case 'agents': {
        // ?group=<id> narrows the list to agents who can see that group —
        // i.e. exactly the accounts the ticket endpoints accept as
        // (additional) assignee for a ticket in it. Used by the assignee
        // pickers so nobody is offered people outside the ticket's teams.
        const groupFilter = query.group ? query.group.toString() : null
        if (groupFilter && !require('mongoose').Types.ObjectId.isValid(groupFilter)) {
          return apiUtil.sendApiError_InvalidPostData(res)
        }
        const { resolveVisibleGroups } = require('../../../helpers/visibleGroups')
        const accounts = await User.getAgents(obj)
        const resAccounts = []
        for (const account of accounts) {
          if (groupFilter) {
            const visible = (await resolveVisibleGroups(account)).map(g => g.toString())
            if (!visible.includes(groupFilter)) continue
          }
          const a = account.toObject()
          const departments = await Department.getUserDepartments(account._id)
          a.departments = departments.map(function (department) {
            return { name: department.name, _id: department._id }
          })
          const teams = await Team.getTeamsOfUser(account._id)
          a.teams = teams.map(function (team) {
            return { name: team.name, _id: team._id }
          })
          resAccounts.push(a)
        }
        return apiUtil.sendApiSuccess(res, { accounts: resAccounts, count: resAccounts.length })
      }
      case 'admins': {
        const accounts = await User.getAdmins(obj)
        const resAccounts = []
        for (const account of accounts) {
          const a = account.toObject()
          const departments = await Department.getUserDepartments(account._id)
          a.departments = departments.map(function (department) {
            return { name: department.name, _id: department._id }
          })
          const teams = await Team.getTeamsOfUser(account._id)
          a.teams = teams.map(function (team) {
            return { name: team.name, _id: team._id }
          })
          resAccounts.push(a)
        }
        return apiUtil.sendApiSuccess(res, { accounts: resAccounts, count: resAccounts.length })
      }
      default:
        return apiUtil.sendApiError_InvalidPostData(res)
    }
  } catch (err) {
    return apiUtil.sendApiError(res, 500, err.message)
  }
}

accountsApi.update = async function (req, res) {
  const username = req.params.username
  const postData = req.body
  if (!username || !postData) return apiUtil.sendApiError_InvalidPostData(res)

  let passwordUpdated = false

  try {
    // SETTINGS
    const SettingsUtil = require('../../../settings/settingsUtil')
    const settingsContent = await SettingsUtil.getSettings()
    const settings = settingsContent.data.settings
    const passwordComplexityEnabled = settings.accountsPasswordComplexity.value

    // USER
    let user = await User.getByUsername(username)
    if (!user) throw new Error('Invalid User')

    const refusal = accountGuard.refuseChange(req.user, user, postData.role)
    if (refusal) return apiUtil.sendApiError(res, 403, refusal)

    postData._id = user._id.toString()
    if (
      postData.password !== undefined &&
      postData.password !== '' &&
      postData.passwordConfirm !== undefined &&
      postData.passwordConfirm !== ''
    ) {
      if (postData.password.length < 4 || postData.passwordConfirm.length < 4) throw new Error('Password length is too short.')
      if (postData.password === postData.passwordConfirm) {
        if (passwordComplexityEnabled) {
          if (!passwordComplexity.validate(postData.password)) throw new Error('Password does not meet requirements')
        }

        user.password = postData.password
        passwordUpdated = true
      } else throw new Error('Password and Confirm Password do not match.')
    }

    if (postData.fullname !== undefined && postData.fullname.length > 0) user.fullname = postData.fullname
    if (postData.email !== undefined && postData.email.length > 0) user.email = postData.email
    if (postData.title !== undefined && postData.title.length > 0) user.title = postData.title
    if (postData.role !== undefined && postData.role.length > 0) user.role = postData.role

    if (postData.preferences !== undefined) user.preferences = { ...user.preferences, ...postData.preferences }

    user = await user.save()
    const populatedUser = await user.populate('role')
    const resUser = apiUtil.stripUserFields(populatedUser)

    // GROUPS
    let groups = []
    // Companion to the stripAgentsFromGroups boot migration: if the request
    // results in an agent/admin role, clean group memberships immediately
    // instead of waiting for the next server restart. Any `postData.groups`
    // in the request is ignored on this path — re-adding the user to
    // customer-side groups would just be re-creating the staleness we're
    // here to prevent.
    const newRoleIsElevated = populatedUser.role.isAdmin || populatedUser.role.isAgent
    if (newRoleIsElevated) {
      const TicketSchema = require('../../../models/ticket')
      const allGroups = await Group.getAllGroups()
      for (const g of allGroups) {
        // Identify the personal group that createPublicAccount auto-creates
        // for every signup ({ name: email, members: [user], sendMailTo:
        // [user], public: true }). Once the user is elevated to support,
        // that group is orphaned: they no longer reach it through their
        // Team→Department chain, and it stays as an empty public group in
        // the admin UI forever. If it still has only this one user as the
        // sole member/sendMailTo recipient AND no ticket has ever
        // referenced it, drop the group entirely instead of just stripping
        // membership. Tickets keep the group alive — including soft-deleted
        // ones, so a trash-restore still finds its parent.
        const onlyMemberIsUser = Array.isArray(g.members) &&
          g.members.length === 1 &&
          String(g.members[0]._id) === postData._id
        const onlySendMailIsUser = Array.isArray(g.sendMailTo) &&
          g.sendMailTo.length <= 1 &&
          (g.sendMailTo.length === 0 || String(g.sendMailTo[0]._id) === postData._id)
        if (onlyMemberIsUser && onlySendMailIsUser && g.public === true) {
          const ticketCount = await TicketSchema.countDocuments({ group: g._id })
          if (ticketCount === 0) {
            await Group.deleteOne({ _id: g._id })
            winston.info(`accounts:update: deleted personal group "${g.name}" after role elevation of ${username}`)
            continue
          }
        }

        let touched = false
        if (g.isMember(postData._id)) {
          await g.removeMember(postData._id)
          touched = true
        }
        if (Array.isArray(g.sendMailTo) && g.sendMailTo.find(m => String(m._id) === String(postData._id))) {
          await g.removeSendMailTo(postData._id)
          touched = true
        }
        if (touched) await g.save()
      }
      // groups stays empty — response correctly reflects no membership.
    } else if (!postData.groups) {
      groups = await Group.getAllGroupsOfUser(postData._id)
    } else {
      const allGroups = await Group.getAllGroups()
      for (const g of allGroups) {
        if (postData.groups.includes(g._id.toString())) {
          if (g.isMember(postData._id)) {
            groups.push(g)
          } else {
            const result = await g.addMember(postData._id)
            if (result) {
              await g.save()
              groups.push(g)
            }
          }
        } else {
          const result = await g.removeMember(postData._id)
          if (result) await g.save()
        }
      }
    }

    // TEAMS
    let teams = []
    if (!postData.teams) {
      teams = await Team.getTeamsOfUser(postData._id)
    } else {
      const allTeams = await Team.getTeams()
      for (const t of allTeams) {
        if (postData.teams.includes(t._id.toString())) {
          if (t.isMember(postData._id)) teams.push(t)
          else {
            const result = await t.addMember(postData._id)
            if (result) {
              await t.save()
              teams.push(t)
            }
          }
        } else {
          const result = await t.removeMember(postData._id)
          if (result) await t.save()
        }
      }
    }

    // DEPARTMENTS
    const departments = await Department.getUserDepartments(postData._id)

    user = resUser.toJSON()
    user.groups = groups.map(g => {
      return { _id: g._id, name: g.name }
    })

    if ((user.role.isAgent || user.role.isAdmin) && teams.length > 0) {
      user.teams = teams.map(t => {
        return { _id: t._id, name: t.name }
      })

      user.departments = departments.map(d => {
        return { _id: d._id, name: d.name }
      })
    }

    if (passwordUpdated) {
      const Session = require('../../../models/session')
      await Session.destroy(user._id)
    }

    return apiUtil.sendApiSuccess(res, { user })
  } catch (e) {
    const error = { name: e.name, message: e.message }
    return apiUtil.sendApiError(res, 400, error)
  }
}

accountsApi.saveProfile = async (req, res) => {
  const payload = req.body
  const user = req.user

  if (
    !payload._id ||
    !user._id ||
    payload._id.toString() !== user._id.toString() ||
    (payload.username || '').toLowerCase() !== (user.username || '').toLowerCase()
  ) { return apiUtil.sendApiError(res, 400, 'Invalid User Account') }

  try {
    let dbUser = await User.findOne({ _id: payload._id })
    if (!dbUser) return apiUtil.sendApiError(res, 404, 'Invalid User Account')

    if (payload.fullname !== undefined && payload.fullname !== null) dbUser.fullname = payload.fullname
    if (payload.title !== undefined && payload.title !== null) dbUser.title = payload.title
    if (payload.workNumber !== undefined && payload.workNumber !== null) dbUser.workNumber = payload.workNumber
    if (payload.mobileNumber !== undefined && payload.mobileNumber !== null) { dbUser.mobileNumber = payload.mobileNumber }

    // User Preferences
    if (payload.preferences !== undefined && payload.preferences !== null) {
      if (payload.preferences.timezone) dbUser.preferences.timezone = payload.preferences.timezone
    }

    dbUser = await dbUser.save()
    return apiUtil.sendApiSuccess(res, { user: dbUser })
  } catch (error) {
    return apiUtil.sendApiError(res, 500, error.message)
  }
}

// Upload the authenticated user's own profile picture. Unlike the legacy
// /accounts/uploadimage (which trusts a form `_id` — IDOR-prone), this always
// targets req.user._id. The image is square-cropped to 512px JPEG via sharp;
// each upload gets a fresh filename to bust the browser cache and the previous
// avatar is removed so files don't accumulate.
accountsApi.uploadProfileImage = async (req, res) => {
  const user = req.user
  if (!user || !user._id) return apiUtil.sendApiError(res, 401, 'Invalid User Auth.')

  const Busboy = require('busboy')
  const path = require('path')
  const MAX_BYTES = 5 * 1024 * 1024 // 5 MB pre-resize ceiling for avatars
  let busboy
  try {
    busboy = Busboy({ headers: req.headers, limits: { files: 1, fileSize: MAX_BYTES } })
  } catch (_err) {
    return apiUtil.sendApiError(res, 400, 'Expected multipart/form-data')
  }

  const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
  let error = null
  let truncated = false
  let uploadedMime = null
  const chunks = []

  busboy.on('file', function (_name, file, info) {
    const mimetype = info.mimeType || ''
    if (ALLOWED_MIME.indexOf(mimetype) === -1) {
      error = { status: 400, message: 'Invalid File Type' }
      return file.resume()
    }
    uploadedMime = mimetype
    file.on('limit', function () {
      truncated = true
      error = { status: 400, message: 'File too large (max 5 MB)' }
    })
    file.on('data', function (chunk) {
      if (!error) chunks.push(chunk)
    })
  })

  busboy.on('finish', async function () {
    if (error || truncated) {
      return apiUtil.sendApiError(res, error ? error.status : 400, error ? error.message : 'Upload failed')
    }
    if (!uploadedMime || chunks.length === 0) {
      return apiUtil.sendApiError(res, 400, 'No file in request')
    }

    let buffer = Buffer.concat(chunks)
    chunks.length = 0

    try {
      const sharp = require('sharp')
      buffer = await sharp(buffer, { failOn: 'none' })
        .rotate() // honour EXIF orientation
        .resize({ width: 512, height: 512, fit: 'cover', position: 'centre' })
        .jpeg({ quality: 85, mozjpeg: true })
        .toBuffer()
    } catch (err) {
      winston.warn('Profile image resize failed: ' + err.message)
      return apiUtil.sendApiError(res, 400, 'Invalid image')
    }

    try {
      const fs = require('fs-extra')
      const savePath = path.join(__dirname, '../../../../public/uploads/users')
      fs.ensureDirSync(savePath)

      const newName = 'aProfile_' + user._id + '_' + new Chance().hash({ length: 8 }) + '.jpg'
      fs.writeFileSync(path.join(savePath, newName), buffer)

      const dbUser = await User.findOne({ _id: user._id })
      if (!dbUser) return apiUtil.sendApiError(res, 404, 'Invalid User Account')

      const oldImage = dbUser.image
      dbUser.image = newName
      await dbUser.save()

      // Best-effort cleanup of the previous self-uploaded avatar.
      if (oldImage && oldImage !== newName && oldImage.indexOf('aProfile_') === 0) {
        try { fs.removeSync(path.join(savePath, oldImage)) } catch (_e) {}
      }

      try {
        const emitter = require('../../../emitter')
        emitter.emit('trudesk:profileImageUpdate', { userid: dbUser._id, img: newName })
      } catch (_e) {}

      return apiUtil.sendApiSuccess(res, { image: newName, user: dbUser })
    } catch (err) {
      return apiUtil.sendApiError(res, 500, err.message)
    }
  })

  req.pipe(busboy)
}

accountsApi.generateMFA = async (req, res) => {
  const payload = req.body
  const user = req.user

  if (
    !payload._id ||
    !user._id ||
    payload._id.toString() !== user._id.toString() ||
    (payload.username || '').toLowerCase() !== (user.username || '').toLowerCase()
  ) { return apiUtil.sendApiError(res, 400, 'Invalid User Account') }

  try {
    const dbUser = await User.findOne({ _id: payload._id })
    if (!dbUser) return apiUtil.sendApiError(res, 404, 'Invalid User Account')

    if (!dbUser.hasL2Auth) {
      const key = await dbUser.generateL2Auth()
      const uri = `otpauth://totp/Trudesk:${dbUser.username}-${req.hostname}?secret=${key}&issuer=Trudesk`

      return apiUtil.sendApiSuccess(res, { key, uri })
    } else {
      return apiUtil.sendApiError(res, 400, 'Invalid Account')
    }
  } catch (e) {
    return apiUtil.sendApiError(res, 500, e)
  }
}

accountsApi.verifyMFA = async (req, res) => {
  const payload = req.body
  if (!payload.tOTPKey) return apiUtil.sendApiError(res, 400, 'Invalid Verification')

  req.user.tOTPKey = payload.tOTPKey

  const passport = require('../../../passport')
  passport().authenticate('totp-verify', async (err, success) => {
    if (err || !success) return apiUtil.sendApiError(res, 400, 'Invalid Verification')

    try {
      const user = await User.findOne({ _id: req.user._id })
      if (!user) return apiUtil.sendApiError(res, 404, 'Invalid Verification')

      user.tOTPKey = req.user.tOTPKey
      user.tOTPPeriod = 30
      user.hasL2Auth = true

      await user.save()
      return apiUtil.sendApiSuccess(res)
    } catch (e) {
      return apiUtil.sendApiError(res, 500, e.message)
    }
  })(req, res)
}

accountsApi.disableMFA = async (req, res) => {
  const payload = req.body
  if (!payload.confirmPassword) return apiUtil.sendApiError(res, 400, 'Invalid Credentials')

  try {
    let user = await User.findOne({ _id: req.user._id }, '+password')
    if (!user) return apiUtil.sendApiError(res, 400, 'Invalid Account')

    if (!User.validate(payload.confirmPassword, user.password)) { return apiUtil.sendApiError(res, 400, 'Invalid Credentials') }

    user.tOTPKey = null
    user.tOTPPeriod = null
    user.hasL2Auth = false

    user = await user.save()
    return apiUtil.sendApiSuccess(res)
  } catch (e) {
    return apiUtil.sendApiError(res, 500, e.message)
  }
}

accountsApi.updatePassword = async (req, res) => {
  const payload = req.body
  const user = req.user
  if (!payload.currentPassword || !payload.newPassword || !payload.confirmPassword) { return apiUtil.sendApiError(res, 400, 'Invalid Post Data') }

  if (payload.newPassword !== payload.confirmPassword) return apiUtil.sendApiError(res, 400, 'Invalid Post Data')

  try {
    let dbUser = await User.findOne({ _id: user._id }, '+password')
    if (!dbUser) return apiUtil.sendApiError(res, 400, 'Invalid User')

    if (!User.validate(payload.currentPassword, dbUser.password)) { return apiUtil.sendApiError(res, 400, 'Invalid Credentials') }

    // SETTINGS
    const SettingsUtil = require('../../../settings/settingsUtil')
    const settingsContent = await SettingsUtil.getSettings()
    const settings = settingsContent.data.settings
    const passwordComplexityEnabled = settings.accountsPasswordComplexity.value

    if (passwordComplexityEnabled && !passwordComplexity.validate(payload.newPassword)) { throw new Error('Password does not meet requirements') }

    dbUser.password = payload.newPassword

    dbUser = await dbUser.save()

    const Session = require('../../../models/session')
    await Session.destroy(dbUser._id)

    return apiUtil.sendApiSuccess(res, {})
  } catch (err) {
    return apiUtil.sendApiError(res, 500, err.message)
  }
}

module.exports = accountsApi

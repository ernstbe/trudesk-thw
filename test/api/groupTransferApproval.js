/* eslint-disable no-unused-expressions */
const expect = require('chai').expect
const superagent = require('superagent')
const ioClient = require('socket.io-client')
const mongoose = require('mongoose')

const userSchema = require('../../src/models/user')
const roleSchema = require('../../src/models/role')
const groupSchema = require('../../src/models/group')
const teamSchema = require('../../src/models/team')
const departmentSchema = require('../../src/models/department')
const ticketModel = require('../../src/models/ticket')
const tickettype = require('../../src/models/tickettype')
const prioritySchema = require('../../src/models/ticketpriority')
const statusSchema = require('../../src/models/ticketStatus')
const Notification = require('../../src/models/notification')
const GroupTransferRequest = require('../../src/models/groupTransferRequest')
const taskRunner = require('../../src/taskrunner')

// #group-transfer-approval: moving a ticket into a group the caller is not
// responsible for via team→department (and the caller is no admin) files a
// transfer request instead of moving it; the agents responsible for the target
// group decide. Agents are never group members, so the fixtures use none.
describe('group transfer approval', function () {
  this.timeout(20000)

  const baseUrl = 'http://localhost:3111'
  const PW = '$2a$04$350Dkwcq9EpJLFhbeLB0buFcyFkI9q3edQEPpy/zqLjROMD9LPToW'
  const tokens = {
    admin: 'gta-admin-token',
    requester: 'gta-requester-token',
    approver: 'gta-approver-token',
    outsider: 'gta-outsider-token',
    poorAssignee: 'gta-poor-assignee-token',
    lead: 'gta-lead-token',
    customer: 'gta-customer-token'
  }

  const users = {}
  let sourceGroup, targetGroup, emptyGroup, hiddenGroup
  const teams = []
  const departments = []
  let typeId, priorityId, closedStatusId, openStatusId
  const createdTickets = []

  function api (method, path, token) {
    return superagent[method](baseUrl + path)
      .set('accesstoken', token)
      .type('json')
      .ok(() => true)
  }

  async function makeTicket (groupId, extra) {
    const owner = users.admin
    const t = await ticketModel.create(Object.assign({
      owner: owner._id,
      group: groupId,
      type: typeId,
      status: openStatusId,
      priority: priorityId,
      subject: 'transfer fixture ' + (createdTickets.length + 1),
      issue: 'fixture'
    }, extra || {}))
    createdTickets.push(t)
    return t
  }

  function moveV2 (ticket, groupId, token, extra) {
    return api('put', '/api/v2/tickets/' + ticket.uid, token).send({
      ticket: Object.assign({ group: groupId.toString() }, extra || {})
    })
  }

  async function requestTransfer (ticket, groupId, reason) {
    const res = await moveV2(ticket, groupId, tokens.requester, { groupTransferReason: reason || 'Zuständigkeit liegt dort' })
    expect(res.status, JSON.stringify(res.body)).to.equal(202)
    return res.body.transferRequest
  }

  before(async function () {
    const roles = await roleSchema.getRoles()
    const adminRole = roles.find(r => r.normalized === 'admin')
    const supportRole = roles.find(r => r.normalized === 'support')

    const mk = (key, role) => userSchema.create({
      username: 'gta.' + key,
      password: PW,
      fullname: 'GTA ' + key,
      email: 'gta.' + key + '@trudesk.io',
      role: role._id,
      accessToken: tokens[key]
    })
    users.admin = await mk('admin', adminRole)
    users.requester = await mk('requester', supportRole)
    users.approver = await mk('approver', supportRole)
    users.outsider = await mk('outsider', supportRole)
    users.poorAssignee = await mk('poorAssignee', supportRole)
    users.lead = await mk('lead', supportRole)
    users.customer = await mk('customer', roles.find(r => r.normalized === 'user'))

    sourceGroup = await groupSchema.create({ name: 'GTA Source', members: [users.customer._id] })
    targetGroup = await groupSchema.create({ name: 'GTA Target' })
    emptyGroup = await groupSchema.create({ name: 'GTA Empty' })
    hiddenGroup = await groupSchema.create({ name: 'GTA Hidden', private: true, members: [users.poorAssignee._id] })

    const assign = async (name, members, groups) => {
      const team = await teamSchema.create({ name: 'GTA ' + name, members: members.map(u => u._id) })
      teams.push(team)
      departments.push(await departmentSchema.create({ name: 'GTA ' + name, teams: [team._id], groups: groups.map(g => g._id) }))
    }
    // poorAssignee only sees the source group — not assignable after a move.
    await assign('Source Team', [users.requester, users.outsider, users.poorAssignee, users.lead], [sourceGroup])
    await assign('Target Team', [users.approver, users.lead], [targetGroup])
    await assign('Admin Team', [users.admin], [sourceGroup, targetGroup, emptyGroup])

    const type = await tickettype.getTypeByName('Task')
    typeId = type._id
    let priority = await prioritySchema.findOne({ default: true })
    if (!priority) priority = await prioritySchema.findOne({})
    priorityId = priority._id
    closedStatusId = (await statusSchema.findOne({ isResolved: true }))._id
    openStatusId = (await statusSchema.findOne({ uid: 1 }))._id
  })

  after(async function () {
    await GroupTransferRequest.deleteMany({ ticket: { $in: createdTickets.map(t => t._id) } })
    await ticketModel.deleteMany({ _id: { $in: createdTickets.map(t => t._id) } })
    await departmentSchema.deleteMany({ _id: { $in: departments.map(d => d._id) } })
    await teamSchema.deleteMany({ _id: { $in: teams.map(t => t._id) } })
    await groupSchema.deleteMany({ _id: { $in: [sourceGroup._id, targetGroup._id, emptyGroup._id, hiddenGroup._id] } })
    await userSchema.deleteMany({ _id: { $in: Object.values(users).map(u => u._id) } })
  })

  describe('moving a ticket', function () {
    it('moves directly when the caller is responsible for both groups', async function () {
      const t = await makeTicket(targetGroup._id)
      const res = await moveV2(t, sourceGroup._id, tokens.lead)
      expect(res.status).to.equal(200)
      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.group.toString()).to.equal(sourceGroup._id.toString())
    })

    it('moves directly when the caller is an admin', async function () {
      const t = await makeTicket(sourceGroup._id)
      const res = await moveV2(t, targetGroup._id, tokens.admin)
      expect(res.status).to.equal(200)
      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.group.toString()).to.equal(targetGroup._id.toString())
    })

    it('a direct move removes assignees who cannot see the new group and says so in the history', async function () {
      for (const version of ['v2', 'v1']) {
        const t = await makeTicket(sourceGroup._id, {
          assignee: users.poorAssignee._id,
          additionalAssignees: [users.outsider._id, users.lead._id]
        })
        // Clients may send the unchanged assignee along with the new group.
        const change = { group: targetGroup._id.toString(), assignee: users.poorAssignee._id.toString() }
        const res = version === 'v2'
          ? await moveV2(t, targetGroup._id, tokens.lead, change)
          : await api('put', '/api/v1/tickets/' + t._id, tokens.lead).send(change)
        expect(res.status, version).to.equal(200)

        const reloaded = await ticketModel.findById(t._id).lean()
        expect(reloaded.group.toString()).to.equal(targetGroup._id.toString())
        expect(reloaded.assignee, version).to.not.exist
        expect(reloaded.additionalAssignees.map(String)).to.deep.equal([users.lead._id.toString()])
        const history = reloaded.history.map(h => h.description)
        expect(history).to.include('Bearbeiter GTA poorAssignee entfernt: kein Zugriff auf GTA Target')
        expect(history).to.include('Weiterer Bearbeiter GTA outsider entfernt: kein Zugriff auf GTA Target')
      }
    })

    it('a direct move keeps an assignee who can see the new group', async function () {
      const t = await makeTicket(sourceGroup._id, { assignee: users.lead._id })
      expect((await moveV2(t, targetGroup._id, tokens.admin)).status).to.equal(200)
      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.assignee.toString()).to.equal(users.lead._id.toString())
    })

    it('an update without a move leaves the assignee alone', async function () {
      const t = await makeTicket(targetGroup._id, { assignee: users.poorAssignee._id })
      const res = await moveV2(t, targetGroup._id, tokens.lead, { subject: 'transfer fixture edited' })
      expect(res.status).to.equal(200)
      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.assignee.toString()).to.equal(users.poorAssignee._id.toString())
    })

    it('rejects a foreign-group move without reason with 400 (v2 and v1)', async function () {
      const t = await makeTicket(sourceGroup._id)
      const res = await moveV2(t, targetGroup._id, tokens.requester)
      expect(res.status).to.equal(400)
      const resV1 = await api('put', '/api/v1/tickets/' + t._id, tokens.requester).send({ group: targetGroup._id.toString(), groupTransferReason: '  ' })
      expect(resV1.status).to.equal(400)
      expect(await GroupTransferRequest.countDocuments({ ticket: t._id })).to.equal(0)
    })

    it('files a request (202) with reason, keeps the group and applies the other fields', async function () {
      const t = await makeTicket(sourceGroup._id)
      const res = await moveV2(t, targetGroup._id, tokens.requester, {
        groupTransferReason: 'Fachlich zuständig',
        subject: 'Neuer Betreff'
      })
      expect(res.status).to.equal(202)
      expect(res.body.success).to.be.true
      expect(res.body.transferRequest).to.exist
      expect(res.body.transferRequest.status).to.equal('pending')
      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.group.toString()).to.equal(sourceGroup._id.toString())
      expect(reloaded.subject).to.equal('Neuer Betreff')
      expect(reloaded.history.some(h => h.action === 'ticket:transfer:requested')).to.be.true

      const n = await Notification.findOne({ owner: users.approver._id, 'data.transferRequestId': res.body.transferRequest._id })
      expect(n).to.exist
    })

    it('v1 update also answers 202 for a foreign-group move', async function () {
      const t = await makeTicket(sourceGroup._id)
      const res = await api('put', '/api/v1/tickets/' + t._id, tokens.requester).send({
        group: targetGroup._id.toString(),
        groupTransferReason: 'per v1'
      })
      expect(res.status).to.equal(202)
      expect(res.body.transferRequest.status).to.equal('pending')
    })

    it('rejects a second request for the same ticket with 409', async function () {
      const t = await makeTicket(sourceGroup._id)
      await requestTransfer(t, targetGroup._id)
      const res = await moveV2(t, emptyGroup._id, tokens.requester, { groupTransferReason: 'noch eine' })
      expect(res.status).to.equal(409)
    })

    it('refuses private and unknown groups for agents and admins (403)', async function () {
      const t = await makeTicket(sourceGroup._id)
      for (const target of [hiddenGroup._id, new mongoose.Types.ObjectId(), 'nonsense']) {
        for (const token of [tokens.requester, tokens.admin]) {
          const res = await moveV2(t, target, token, { groupTransferReason: 'x' })
          expect(res.status).to.equal(403)
        }
      }
    })

    it('refuses foreign groups for customers (403)', async function () {
      const t = await makeTicket(sourceGroup._id)
      const res = await moveV2(t, targetGroup._id, tokens.customer, { groupTransferReason: 'x' })
      expect(res.status).to.equal(403)
      expect(await GroupTransferRequest.countDocuments({ ticket: t._id })).to.equal(0)
    })

    it('an admin moving directly withdraws the pending request', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)
      const res = await moveV2(t, emptyGroup._id, tokens.admin)
      expect(res.status).to.equal(200)
      const r = await GroupTransferRequest.findById(tr._id)
      expect(r.status).to.equal('withdrawn')
    })
  })

  describe('approve', function () {
    it('403 for a non-approver, 200 for an approver (group changed, history written)', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)

      const denied = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.outsider).send({})
      expect(denied.status).to.equal(403)

      const res = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.approver).send({})
      expect(res.status, JSON.stringify(res.body)).to.equal(200)
      expect(res.body.transferRequest.status).to.equal('approved')

      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.group.toString()).to.equal(targetGroup._id.toString())
      expect(reloaded.history.some(h => h.action === 'ticket:transfer:approved')).to.be.true

      const n = await Notification.findOne({ owner: users.requester._id, 'data.kind': 'transfer:approved', 'data.transferRequestId': tr._id })
      expect(n).to.exist
    })

    it('a second approve answers 409', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)
      const first = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.approver).send({})
      expect(first.status).to.equal(200)
      const second = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.approver).send({})
      expect(second.status).to.equal(409)
    })

    it('rejects an assignee without access to the target group (403), accepts a valid one', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)

      const bad = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.approver)
        .send({ assigneeId: users.poorAssignee._id.toString() })
      expect(bad.status).to.equal(403)
      expect((await GroupTransferRequest.findById(tr._id)).status).to.equal('pending')

      const ok = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.approver)
        .send({ assigneeId: users.approver._id.toString() })
      expect(ok.status).to.equal(200)
      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.assignee.toString()).to.equal(users.approver._id.toString())
    })

    it('clears an assignee who cannot see the target group', async function () {
      const t = await makeTicket(sourceGroup._id, { assignee: users.poorAssignee._id })
      const tr = await requestTransfer(t, targetGroup._id)
      const res = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.approver).send({})
      expect(res.status).to.equal(200)
      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.assignee).to.not.exist
    })

    it('falls back to admins when no agent is responsible for the target group', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, emptyGroup._id)

      const byAgent = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.approver).send({})
      expect(byAgent.status).to.equal(403)

      const byAdmin = await api('post', '/api/v2/transfer-requests/' + tr._id + '/approve', tokens.admin).send({})
      expect(byAdmin.status).to.equal(200)
    })
  })

  describe('reading while a request is pending', function () {
    const single = (t, token) => api('get', '/api/v2/tickets/' + t.uid, token)

    it('lets only the approver read the ticket, without internals, until it is decided', async function () {
      const t = await makeTicket(sourceGroup._id, {
        notes: [{ owner: users.admin._id, date: new Date(), note: 'intern' }]
      })
      expect((await single(t, tokens.approver)).status).to.equal(403)
      const tr = await requestTransfer(t, targetGroup._id)

      const res = await single(t, tokens.approver)
      expect(res.status, JSON.stringify(res.body)).to.equal(200)
      expect(res.body.readOnly).to.be.true
      expect(res.body.ticket.subject).to.equal(t.subject)
      expect(res.body.ticket.notes).to.have.lengthOf(0)
      expect(res.body.ticket.history).to.have.lengthOf(0)
      expect((await ticketModel.findById(t._id).lean()).notes).to.have.lengthOf(1)

      const own = await single(t, tokens.requester)
      expect(own.body.readOnly).to.not.exist
      expect(own.body.ticket.notes).to.have.lengthOf(1)

      const pending = await api('get', '/api/v2/tickets/' + t.uid + '/transfer-request', tokens.approver)
      expect(pending.status).to.equal(200)
      expect(pending.body.transferRequest.canDecide).to.be.true

      // read only
      const write = await api('put', '/api/v2/tickets/' + t.uid, tokens.approver).send({ ticket: { subject: 'x' } })
      expect(write.status).to.equal(403)

      await api('post', '/api/v2/transfer-requests/' + tr._id + '/deny', tokens.approver).send({ comment: 'nein' })
      expect((await single(t, tokens.approver)).status).to.equal(403)
    })

    it('stays closed for agents who are not approvers', async function () {
      const t = await makeTicket(sourceGroup._id)
      await requestTransfer(t, emptyGroup._id)
      expect((await single(t, tokens.approver)).status).to.equal(403)
      expect((await api('get', '/api/v2/tickets/' + t.uid + '/transfer-request', tokens.approver)).status).to.equal(403)
    })
  })

  describe('deny', function () {
    it('requires a comment (400) and writes an internal note plus a notification with the reason', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)

      const noComment = await api('post', '/api/v2/transfer-requests/' + tr._id + '/deny', tokens.approver).send({ comment: ' ' })
      expect(noComment.status).to.equal(400)

      const res = await api('post', '/api/v2/transfer-requests/' + tr._id + '/deny', tokens.approver).send({ comment: 'Nicht unser Thema' })
      expect(res.status).to.equal(200)
      expect(res.body.transferRequest.status).to.equal('denied')
      expect(res.body.transferRequest.decisionComment).to.equal('Nicht unser Thema')

      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.group.toString()).to.equal(sourceGroup._id.toString())
      expect(reloaded.comments).to.have.lengthOf(0)
      expect(reloaded.notes.some(n => /Nicht unser Thema/.test(n.note))).to.be.true

      const n = await Notification.findOne({ owner: users.requester._id, 'data.kind': 'transfer:denied', 'data.transferRequestId': tr._id })
      expect(n).to.exist
      expect(n.message).to.contain('Nicht unser Thema')
    })

    it('allows asking again after a denial and reports previousDenials', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)
      await api('post', '/api/v2/transfer-requests/' + tr._id + '/deny', tokens.approver).send({ comment: 'Erstmal nicht' })

      const again = await requestTransfer(t, targetGroup._id, 'Jetzt aber')
      expect(again._id).to.not.equal(tr._id)

      const single = await api('get', '/api/v2/tickets/' + t.uid + '/transfer-request', tokens.requester)
      expect(single.status).to.equal(200)
      expect(single.body.transferRequest.previousDenials).to.have.lengthOf(1)
      expect(single.body.transferRequest.previousDenials[0].decisionComment).to.equal('Erstmal nicht')
      expect(single.body.transferRequest.canWithdraw).to.be.true
      expect(single.body.transferRequest.canDecide).to.be.false

      const incoming = await api('get', '/api/v2/transfer-requests?box=incoming&status=pending', tokens.approver)
      const item = incoming.body.transferRequests.find(r => r._id === again._id)
      expect(item).to.exist
      expect(item.canDecide).to.be.true
      expect(item.previousDenials).to.have.lengthOf(1)
    })
  })

  describe('withdraw', function () {
    it('403 for others, withdrawn for the requester, then a new request is possible', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)

      const byOther = await api('post', '/api/v2/transfer-requests/' + tr._id + '/withdraw', tokens.approver).send({})
      expect(byOther.status).to.equal(403)

      const res = await api('post', '/api/v2/transfer-requests/' + tr._id + '/withdraw', tokens.requester).send({})
      expect(res.status).to.equal(200)
      expect(res.body.transferRequest.status).to.equal('withdrawn')

      const reloaded = await ticketModel.findById(t._id).lean()
      expect(reloaded.history.some(h => h.action === 'ticket:transfer:withdrawn')).to.be.true

      await requestTransfer(t, targetGroup._id, 'neu')
    })

    it('closing the ticket withdraws the pending request', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)
      const res = await api('put', '/api/v2/tickets/' + t.uid, tokens.requester).send({ ticket: { status: closedStatusId.toString() } })
      expect(res.status).to.equal(200)
      expect((await GroupTransferRequest.findById(tr._id)).status).to.equal('withdrawn')
    })

    it('closing via batch update withdraws the pending request', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)
      const res = await api('put', '/api/v2/tickets/batch', tokens.requester).send({ batch: [{ id: t._id.toString(), status: closedStatusId.toString() }] })
      expect(res.status).to.equal(200)
      expect((await GroupTransferRequest.findById(tr._id)).status).to.equal('withdrawn')
    })

    it('deleting the ticket removes its pending request', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)
      const res = await api('delete', '/api/v2/tickets/' + t.uid, tokens.admin)
      expect(res.status).to.equal(200)
      expect(await GroupTransferRequest.findById(tr._id)).to.not.exist
    })
  })

  describe('lists', function () {
    it('outgoing shows own requests, count shows pending incoming', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)

      const outgoing = await api('get', '/api/v2/transfer-requests?box=outgoing', tokens.requester)
      expect(outgoing.status).to.equal(200)
      expect(outgoing.body.transferRequests.some(r => r._id === tr._id)).to.be.true
      expect(outgoing.body.transferRequests.every(r => r.requestedBy._id === users.requester._id.toString())).to.be.true

      const incomingOutsider = await api('get', '/api/v2/transfer-requests?box=incoming', tokens.outsider)
      expect(incomingOutsider.body.transferRequests.some(r => r._id === tr._id)).to.be.false

      const count = await api('get', '/api/v2/transfer-requests/count', tokens.approver)
      expect(count.status).to.equal(200)
      const expected = await GroupTransferRequest.countDocuments({ status: 'pending', toGroup: targetGroup._id })
      expect(count.body.count).to.equal(expected)

      const badStatus = await api('get', '/api/v2/transfer-requests?status=bogus', tokens.approver)
      expect(badStatus.status).to.equal(400)
    })

    it('GET /tickets/:uid/transfer-request answers 404 without a pending request', async function () {
      const t = await makeTicket(sourceGroup._id)
      const res = await api('get', '/api/v2/tickets/' + t.uid + '/transfer-request', tokens.requester)
      expect(res.status).to.equal(404)
    })
  })

  describe('create gate', function () {
    it('agents create tickets in every group their department makes visible (v2 + v1)', async function () {
      const body = { subject: 'gta create', issue: 'x', type: typeId.toString(), priority: priorityId.toString(), group: targetGroup._id.toString() }
      const v2 = await api('post', '/api/v2/tickets', tokens.approver).send(body)
      expect(v2.status, JSON.stringify(v2.body)).to.equal(200)
      createdTickets.push({ _id: v2.body.ticket._id })
      const v1 = await api('post', '/api/v1/tickets/create', tokens.approver).send(body)
      expect(v1.status, JSON.stringify(v1.body)).to.equal(200)
      createdTickets.push({ _id: v1.body.ticket._id })
    })

    it('still refuses creating tickets in groups the caller cannot see (403)', async function () {
      const body = { subject: 'gta create', issue: 'x', type: typeId.toString(), priority: priorityId.toString(), group: targetGroup._id.toString() }
      const v2 = await api('post', '/api/v2/tickets', tokens.requester).send(body)
      expect(v2.status).to.equal(403)
      const v1 = await api('post', '/api/v1/tickets/create', tokens.requester).send(body)
      expect(v1.status).to.equal(403)
    })

    it('GET /groups lists own groups, ?scope=transfer all non-private targets (agents only)', async function () {
      const names = async (query, token) => {
        const res = await api('get', '/api/v2/groups' + query, token)
        expect(res.status).to.equal(200)
        return res.body.groups.map(g => g.name)
      }
      expect(await names('', tokens.requester)).to.deep.equal(['GTA Source'])
      expect(await names('?member=true', tokens.requester)).to.deep.equal(['GTA Source'])

      const targets = await names('?scope=transfer', tokens.requester)
      expect(targets).to.include.members(['GTA Source', 'GTA Target', 'GTA Empty'])
      expect(targets).to.not.include('GTA Hidden')

      expect(await names('?scope=transfer', tokens.customer)).to.deep.equal(['GTA Source'])
    })
  })

  describe('trudesk web socket path', function () {
    function connect (token) {
      return new Promise(function (resolve, reject) {
        const socket = ioClient(baseUrl, { query: { token }, forceNew: true })
        const timer = setTimeout(() => reject(new Error('socket connect timeout')), 8000)
        socket.on('connect', () => {
          clearTimeout(timer)
          setTimeout(() => resolve(socket), 300)
        })
        socket.on('connect_error', err => {
          clearTimeout(timer)
          reject(err)
        })
      })
    }

    it('refuses a move into a foreign group and tells the client why', async function () {
      const t = await makeTicket(sourceGroup._id)
      const socket = await connect(tokens.requester)
      try {
        const error = new Promise(resolve => socket.on('$trudesk:tickets:group:set:error', resolve))
        socket.emit('$trudesk:tickets:group:set', { _id: t._id.toString(), value: targetGroup._id.toString() })
        const payload = await Promise.race([error, new Promise(resolve => setTimeout(() => resolve(null), 3000))])
        expect(payload).to.exist
        expect(payload.message).to.contain('THW Ticket App')
        const reloaded = await ticketModel.findById(t._id).lean()
        expect(reloaded.group.toString()).to.equal(sourceGroup._id.toString())
      } finally {
        socket.disconnect()
      }
    })

    it('a direct move removes an assignee who cannot see the new group', async function () {
      const t = await makeTicket(sourceGroup._id, { assignee: users.poorAssignee._id })
      const socket = await connect(tokens.lead)
      try {
        socket.emit('$trudesk:tickets:group:set', { _id: t._id.toString(), value: targetGroup._id.toString() })
        let reloaded
        for (let i = 0; i < 60; i++) {
          reloaded = await ticketModel.findById(t._id).lean()
          if (reloaded.group.toString() === targetGroup._id.toString()) break
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        expect(reloaded.group.toString()).to.equal(targetGroup._id.toString())
        expect(reloaded.assignee).to.not.exist
      } finally {
        socket.disconnect()
      }
    })
  })

  describe('reminder job', function () {
    it('reminds approvers once after 14 days, then not again before another 14 days', async function () {
      const t = await makeTicket(sourceGroup._id)
      const tr = await requestTransfer(t, targetGroup._id)
      const DAY = 24 * 60 * 60 * 1000
      await GroupTransferRequest.collection.updateOne({ _id: new mongoose.Types.ObjectId(String(tr._id)) }, { $set: { createdAt: new Date(Date.now() - 15 * DAY) } })

      const reminders = () => Notification.countDocuments({ owner: users.approver._id, 'data.kind': 'transfer:reminder', 'data.transferRequestId': tr._id })

      await taskRunner.remindPendingTransfers(new Date())
      expect(await reminders()).to.equal(1)

      await taskRunner.remindPendingTransfers(new Date(Date.now() + DAY))
      expect(await reminders()).to.equal(1)

      await taskRunner.remindPendingTransfers(new Date(Date.now() + 15 * DAY))
      expect(await reminders()).to.equal(2)
    })
  })
})

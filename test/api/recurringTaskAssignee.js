/* eslint-disable no-unused-expressions */
const expect = require('chai').expect
const superagent = require('superagent')

const userSchema = require('../../src/models/user')
const groupSchema = require('../../src/models/group')
const teamSchema = require('../../src/models/team')
const departmentSchema = require('../../src/models/department')
const ticketModel = require('../../src/models/ticket')
const tickettype = require('../../src/models/tickettype')
const prioritySchema = require('../../src/models/ticketpriority')
const RecurringTask = require('../../src/models/recurringTask')
const taskRunner = require('../../src/taskrunner')

// A recurring task may only name an assignee who can see its group, like a
// ticket. If they lose access later, the ticket is still created, unassigned.
describe('recurring tasks — assignee needs access to the group', function () {
  const url = 'http://localhost:3111/api/v2/recurring-tasks'
  const password = '$2a$04$350Dkwcq9EpJLFhbeLB0buFcyFkI9q3edQEPpy/zqLjROMD9LPToW'
  const agent = superagent.agent()
  let inside, outside, team, department, group, otherGroup, base
  const taskIds = []
  const ticketIds = []

  before(async function () {
    await agent.post('http://localhost:3111/login').send({ 'login-username': 'trudesk', 'login-password': password })

    const person = name => ({ username: name, password, fullname: name, email: name + '@trudesk.io', role: global.supportRoleId })
    inside = await userSchema.create(person('recurring.inside'))
    outside = await userSchema.create(person('recurring.outside'))
    group = await groupSchema.create({ name: 'Recurring Group' })
    otherGroup = await groupSchema.create({ name: 'Recurring Other Group' })
    team = await teamSchema.create({ name: 'Recurring Team', members: [inside._id] })
    department = await departmentSchema.create({ name: 'Recurring Department', teams: [team._id], groups: [group._id] })

    base = {
      name: 'Recurring Assignee',
      ticketSubject: 'Wartung mit Bearbeiter',
      ticketIssue: 'Bitte Wartung durchfuehren',
      ticketType: (await tickettype.getTypeByName('Task'))._id.toString(),
      ticketGroup: group._id.toString(),
      ticketPriority: (await prioritySchema.findOne({}))._id.toString(),
      scheduleType: 'monthly'
    }
  })

  after(async function () {
    await RecurringTask.deleteMany({ _id: { $in: taskIds } })
    await ticketModel.deleteMany({ _id: { $in: ticketIds } })
    await departmentSchema.deleteOne({ _id: department._id })
    await teamSchema.deleteOne({ _id: team._id })
    await groupSchema.deleteMany({ _id: { $in: [group._id, otherGroup._id] } })
    await userSchema.deleteMany({ _id: { $in: [inside._id, outside._id] } })
  })

  const send = (method, path, body) => agent[method](url + path).ok(() => true).send(body)

  async function createTask (extra) {
    const res = await send('post', '', { ...base, ...extra })
    if (res.body.recurringTask) taskIds.push(res.body.recurringTask._id)
    return res
  }

  async function run (id) {
    const ticket = await taskRunner.createTicketFromRecurringTask(await RecurringTask.findById(id))
    ticketIds.push(ticket._id)
    return ticketModel.findById(ticket._id).lean()
  }

  it('rejects an assignee without access on create and stores nothing', async function () {
    const before = await RecurringTask.countDocuments({})
    const res = await createTask({ ticketAssignee: outside._id.toString() })
    expect(res.status).to.equal(403)
    expect(res.body.error).to.contain('recurring.outside')
    expect(await RecurringTask.countDocuments({})).to.equal(before)
  })

  it('answers a malformed assignee id with 400', async function () {
    expect((await createTask({ ticketAssignee: 'garbage' })).status).to.equal(400)
  })

  it('accepts an assignee with access and assigns the ticket', async function () {
    const res = await createTask({ ticketAssignee: inside._id.toString() })
    expect(res.status).to.equal(200)
    const ticket = await run(res.body.recurringTask._id)
    expect(ticket.assignee.toString()).to.equal(inside._id.toString())
  })

  it('checks a changed assignee and a changed group on update', async function () {
    const id = (await createTask({ ticketAssignee: inside._id.toString() })).body.recurringTask._id
    expect((await send('put', '/' + id, { ticketAssignee: outside._id.toString() })).status).to.equal(403)
    expect((await send('put', '/' + id, { ticketGroup: otherGroup._id.toString() })).status).to.equal(403)

    const stored = await RecurringTask.findById(id)
    expect(stored.ticketAssignee.toString()).to.equal(inside._id.toString())
    expect(stored.ticketGroup.toString()).to.equal(group._id.toString())

    const cleared = await send('put', '/' + id, { ticketGroup: otherGroup._id.toString(), ticketAssignee: null })
    expect(cleared.status).to.equal(200)
  })

  it('creates the ticket unassigned once the assignee lost access', async function () {
    const id = (await createTask({ ticketAssignee: inside._id.toString() })).body.recurringTask._id
    await teamSchema.updateOne({ _id: team._id }, { $set: { members: [] } })

    // Unrelated edits must keep working
    expect((await send('put', '/' + id, { name: 'Umbenannt', ticketAssignee: inside._id.toString(), ticketGroup: group._id.toString() })).status).to.equal(200)

    const ticket = await run(id)
    expect(ticket.assignee).to.not.exist
    expect(ticket.subscribers.map(String)).to.not.include(inside._id.toString())
    expect(ticket.group.toString()).to.equal(group._id.toString())
  })
})

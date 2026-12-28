const expect = require('chai').expect
const superagent = require('superagent')

const userSchema = require('../../src/models/user')
const roleSchema = require('../../src/models/role')

// accounts:create/update lets supporters manage helpers. It must not let them
// hand out roles or touch admin accounts, or they could make themselves admin.
describe('account role guard', function () {
  const baseUrl = 'http://localhost:3111'
  const adminToken = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
  const agentToken = 'role-guard-agent-token'
  const password = 'Guard-Test-1'
  const roles = {}
  const names = ['guard.agent', 'guard.admin', 'guard.helper', 'guard.new1', 'guard.new2', 'guard.new3']

  const call = (method, path, body, token = agentToken) =>
    superagent(method, baseUrl + path).set('accesstoken', token).send(body).ok(() => true)
  const load = username => userSchema.findOne({ username }).select('+password')
  const roleOf = async username => String((await load(username)).role._id || (await load(username)).role)

  before(async function () {
    for (const r of await roleSchema.getRoles()) roles[r.normalized] = String(r._id)
  })

  beforeEach(async function () {
    await userSchema.deleteMany({ username: { $in: names } })
    const make = (username, role, extra) =>
      userSchema.create({ username, password, fullname: username, email: username + '@example.test', role, ...extra })
    await make('guard.agent', roles.support, { accessToken: agentToken })
    await make('guard.admin', roles.admin)
    await make('guard.helper', roles.user)
  })

  after(() => userSchema.deleteMany({ username: { $in: names } }))

  it('refuses a supporter changing any role, including their own', async function () {
    for (const name of ['guard.agent', 'guard.helper']) {
      expect((await call('PUT', '/api/v2/accounts/' + name, { role: roles.admin })).status).to.equal(403)
      expect((await call('PUT', '/api/v2/accounts/' + name, { role: [roles.admin] })).status).to.equal(403)
      expect((await call('PUT', '/api/v1/users/' + name, { aRole: roles.admin, saveGroups: false })).status).to.equal(403)
    }
    expect(await roleOf('guard.agent')).to.equal(roles.support)
    expect(await roleOf('guard.helper')).to.equal(roles.user)
  })

  it('refuses a supporter changing, disabling or enabling an admin account', async function () {
    const before = (await load('guard.admin')).password
    const pw = { password: 'Taken-Over-1', passwordConfirm: 'Taken-Over-1', email: 'evil@example.test' }
    expect((await call('PUT', '/api/v2/accounts/guard.admin', pw)).status).to.equal(403)
    expect((await call('PUT', '/api/v1/users/guard.admin', { aPass: pw.password, aPassConfirm: pw.password, saveGroups: false })).status).to.equal(403)
    expect((await call('POST', '/api/v2/accounts/guard.admin/invite', {})).status).to.equal(403)
    expect((await call('GET', '/api/v1/users/guard.admin/enable')).status).to.be.oneOf([401, 403])
    const admin = await load('guard.admin')
    expect(admin.password).to.equal(before)
    expect(admin.email).to.equal('guard.admin@example.test')
  })

  it('gives accounts created by a supporter the default role', async function () {
    const v2 = { username: 'guard.new1', fullname: 'New One', email: 'guard.new1@example.test', role: roles.admin, password, passwordConfirm: password }
    expect((await call('POST', '/api/v2/accounts', v2)).status).to.equal(200)
    expect(await roleOf('guard.new1')).to.equal(roles.user)

    const v1 = { aUsername: 'guard.new2', aFullname: 'New Two', aEmail: 'guard.new2@example.test', aRole: roles.admin, aPass: password, aPassConfirm: password, aGrps: [] }
    expect((await call('POST', '/api/v1/users/create', v1)).status).to.equal(200)
    expect(await roleOf('guard.new2')).to.equal(roles.user)
  })

  it('still lets a supporter edit a helper, also when the unchanged role is sent along', async function () {
    const res = await call('PUT', '/api/v2/accounts/guard.helper', { fullname: 'Renamed', role: roles.user })
    expect(res.status).to.equal(200)
    expect((await load('guard.helper')).fullname).to.equal('Renamed')
  })

  it('still lets an admin assign roles', async function () {
    expect((await call('PUT', '/api/v2/accounts/guard.helper', { role: roles.support }, adminToken)).status).to.equal(200)
    expect(await roleOf('guard.helper')).to.equal(roles.support)
    const v2 = { username: 'guard.new3', fullname: 'New Three', email: 'guard.new3@example.test', role: roles.support, password, passwordConfirm: password }
    expect((await call('POST', '/api/v2/accounts', v2, adminToken)).status).to.equal(200)
    expect(await roleOf('guard.new3')).to.equal(roles.support)
  })
})

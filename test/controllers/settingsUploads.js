const expect = require('chai').expect
const superagent = require('superagent')

const userSchema = require('../../src/models/user')
const roleSchema = require('../../src/models/role')

// Logo and favicon belong to the whole site, only admins may replace them.
describe('logo and favicon uploads', function () {
  const baseUrl = 'http://localhost:3111'
  const username = 'uploads.former-admin'
  const agent = superagent.agent()

  after(() => userSchema.deleteMany({ username }))

  it('refuses a session whose account is no longer an admin', async function () {
    const roles = {}
    for (const r of await roleSchema.getRoles()) roles[r.normalized] = r._id
    await userSchema.deleteMany({ username })
    await userSchema.create({
      username, password: 'Uploads-Test-1', fullname: username, email: username + '@example.test', role: roles.admin
    })
    const send = path => agent.post(baseUrl + '/settings/general/' + path).field('empty', '1').redirects(0).ok(() => true)

    await agent.post(baseUrl + '/login').send({ 'login-username': username, 'login-password': 'Uploads-Test-1' })
    expect((await send('uploadlogo')).status).to.equal(400) // allowed, but no file sent

    await userSchema.updateOne({ username }, { role: roles.support })
    for (const path of ['uploadlogo', 'uploadpagelogo', 'uploadfavicon']) {
      expect((await send(path)).status, path).to.equal(401)
    }
  })
})

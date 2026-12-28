const expect = require('chai').expect
const superagent = require('superagent')

const middleware = require('../../src/middleware/middleware')(null)

// The ticket pages, dashboard, reports and notices of the old UI were removed.
describe('removed ticket pages of the old UI', function () {
  const baseUrl = 'http://localhost:3111'
  const agent = superagent.agent()
  const get = (path, client = agent) => client.get(baseUrl + path).redirects(0).ok(() => true)
  const envBefore = process.env.PWA_BASE_URL

  before(async function () {
    process.env.PWA_BASE_URL = 'https://pwa.example.test/app'
    await agent.post(baseUrl + '/login').send({
      'login-username': 'trudesk',
      'login-password': '$2a$04$350Dkwcq9EpJLFhbeLB0buFcyFkI9q3edQEPpy/zqLjROMD9LPToW'
    })
  })

  after(function () {
    if (envBefore === undefined) delete process.env.PWA_BASE_URL
    else process.env.PWA_BASE_URL = envBefore
  })

  const landingOf = role =>
    new Promise((resolve, reject) => middleware.redirectToLanding({ user: { role } }, { redirect: resolve }, reject))

  it('sends admins to the groups page', async function () {
    for (const path of ['/', '/dashboard']) {
      const res = await get(path)
      expect(res.status).to.equal(302)
      expect(res.headers.location).to.equal('/groups')
    }
    expect((await get('/groups')).status).to.equal(200)
  })

  it('never sends anybody back to the login page, which would loop', async function () {
    const admin = global.roles.find(r => r.normalized === 'admin')
    const user = global.roles.find(r => r.normalized === 'user')
    expect(await landingOf(admin)).to.equal('/groups')
    expect(await landingOf({ _id: '000000000000000000000000', isAdmin: true })).to.equal('/profile')
    expect(await landingOf(user)).to.equal('https://pwa.example.test/app/')
    expect(await landingOf(undefined)).to.equal('https://pwa.example.test/app/')
  })

  it('leads old ticket links to the PWA, also without a login', async function () {
    for (const client of [agent, superagent]) {
      expect((await get('/tickets/1000', client)).headers.location).to.equal('https://pwa.example.test/app/tickets/1000')
      expect((await get('/tickets', client)).headers.location).to.equal('https://pwa.example.test/app/tickets')
    }
    expect((await get('/tickets/%2F%2Fevil.test')).headers.location).to.equal('https://pwa.example.test/app/tickets')
  })

  it('no longer serves the removed pages', async function () {
    for (const path of ['/tickets/print/1000', '/tickets/active/page/1', '/reports', '/reports/generate', '/notices', '/notices/create']) {
      expect((await get(path)).status, path).to.equal(404)
    }
  })
})

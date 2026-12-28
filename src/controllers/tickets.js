/*
      .                              .o8                     oooo
   .o8                             "888                     `888
 .o888oo oooo d8b oooo  oooo   .oooo888   .ooooo.   .oooo.o  888  oooo
   888   `888""8P `888  `888  d88' `888  d88' `88b d88(  "8  888 .8P'
   888    888      888   888  888   888  888ooo888 `"Y88b.   888888.
   888 .  888      888   888  888   888  888    .o o.  )88b  888 `88b.
   "888" d888b     `V88V"V8P' `Y8bod88P" `Y8bod8P' 8""888P' o888o o888o
 ========================================================================
 **/

const xss = require('xss')
const winston = require('../logger')
const { pwaBaseUrl } = require('../helpers/accountTokens')

const ticketsController = {}

function handleError (res, err) {
  if (err) {
    winston.warn(err)
    if (!err.status) res.status = 500
    else res.status = err.status
    return res.render('error', {
      layout: false,
      error: err,
      message: err.message
    })
  }
}

ticketsController.pubNewIssue = async function (req, res) {
  const marked = require('marked')
  const settings = require('../models/setting')

  try {
    const setting = await settings.getSettingByName('allowPublicTickets:enable')
    if (setting && setting.value === true) {
      const privacyPolicy = await settings.getSettingByName('legal:privacypolicy')

      const content = {}
      content.title = 'Neuer Vorgang'
      content.layout = false
      content.data = {}
      if (privacyPolicy === null || privacyPolicy.value === undefined) {
        content.data.privacyPolicy = 'No Privacy Policy has been set.'
      } else {
        content.data.privacyPolicy = xss(marked.parse(privacyPolicy.value))
      }

      return res.render('pub_createTicket', content)
    } else {
      return res.redirect('/')
    }
  } catch (err) {
    return handleError(res, err)
  }
}

// Old links to the ticket pages lead to the same ticket in the PWA.
ticketsController.redirectToApp = async function (req, res) {
  const uid = req.params.uid
  const page = /^\d+$/.test(uid || '') ? `/tickets/${uid}` : '/tickets'

  try {
    return res.redirect(`${await pwaBaseUrl()}${page}`)
  } catch (err) {
    return handleError(res, err)
  }
}

module.exports = ticketsController

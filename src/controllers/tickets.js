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

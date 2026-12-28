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

const winston = require('./logger')
const async = require('async')
const passportSocketIo = require('passport.socketio')
const cookieparser = require('cookie-parser')
const nconf = require('nconf')

// Submodules
const ticketSocket = require('./socketio/ticketSocket')
const presenceSocket = require('./socketio/presenceSocket')
const notificationSocket = require('./socketio/notificationSocket')
const noticeSocket = require('./socketio/noticeSocket')
const backupRestoreSocket = require('./socketio/backupRestoreSocket')
const logsSocket = require('./socketio/logsSocket')

const socketServer = function (ws) {
  'use strict'

  const socketConfig = {
    pingTimeout: nconf.get('socket:pingTimeout') ? nconf.get('socket:pingTimeout') : 15000,
    pingInterval: nconf.get('socket:pingInterval') ? nconf.get('socket:pingInterval') : 30000,
    secret: nconf.get('tokens:secret') ? nconf.get('tokens:secret') : 'trudesk$1234#SessionKeY!2288'
  }

  const io = require('socket.io')(ws.server, {
    pingTimeout: socketConfig.pingTimeout,
    pingInterval: socketConfig.pingInterval
  })

  io.use(function (data, accept) {
    async.waterfall(
      [
        async.constant(data),
        function (data, next) {
          if (!data.request._query.token) {
            return next(null, data)
          }

          const userSchema = require('./models/user')
          // getUserByAccessToken is an async static (returns a Promise) — the
          // legacy node-callback form was silently dropped, so next() never
          // fired and token-authenticated clients (the PWA) hung forever on the
          // handshake. Drive it via the promise instead.
          userSchema
            .getUserByAccessToken(data.request._query.token)
            // The token lookup selects password and access tokens. The user
            // kept on the socket is broadcast in online-status events, so
            // reload it without those fields.
            .then(user => (user ? userSchema.findById(user._id) : null))
            .then(user => {
              if (user) {
                winston.debug('Authenticated socket ' + data.id + ' - ' + user.username)
                data.request.user = user
                data.request.user.logged_in = true
                data.token = data.request._query.token
                return next(null, data)
              }

              data.emit('unauthorized')
              data.disconnect('Unauthorized')
              return next(new Error('Unauthorized'))
            })
            .catch(err => {
              winston.debug('Socket token auth failed: ' + (err && err.message ? err.message : err))
              data.emit('unauthorized')
              data.disconnect('Unauthorized')
              return next(new Error('Unauthorized'))
            })
        },
        function (data, accept) {
          if (data.request && data.request.user && data.request.user.logged_in) {
            data.user = data.request.user
            return accept(null, true)
          }

          return passportSocketIo.authorize({
            cookieParser: cookieparser,
            key: 'connect.sid',
            store: ws.sessionStore,
            secret: socketConfig.secret,
            success: onAuthorizeSuccess
          })(data, accept)
        }
      ],
      function (err) {
        if (err) {
          return accept(new Error(err))
        }

        return accept()
      }
    )
  })

  // io.set('transports', ['polling', 'websocket'])

  io.sockets.on('connection', socket => {
    // Ticket events carry group-scoped content (subject/issue/comments/notes)
    // and must not reach every connected socket — join the same Jugend/Stab
    // group rooms the REST API already scopes reads to, so ticketSocket.js
    // can target `sendToAllClientsInRoom` instead of a global broadcast.
    joinVisibleGroupRooms(socket).catch(err => winston.warn('Failed to join group rooms: ' + err.message))

    // Register Submodules
    ticketSocket.register(socket)
    presenceSocket.register(socket)
    notificationSocket.register(socket)
    noticeSocket.register(socket)
    backupRestoreSocket.register(socket)
    logsSocket.register(socket)
  })

  global.io = io

  // Register Event Loop
  global.socketServer = {
    eventLoop: {
      _loop: 0,
      start: () => {
        global.socketServer.eventLoop._loop = setInterval(() => {
          // The main socket event loop.
          notificationSocket.eventLoop()
          presenceSocket.eventLoop()
        }, 5000)
      },
      stop: () => {
        clearInterval(global.socketServer.eventLoop._loop)
      }
    }
  }

  global.socketServer.eventLoop.start()

  winston.info('SocketServer Running')
}

function onAuthorizeSuccess (data, accept) {
  winston.debug('User successfully connected: ' + data.user.username)

  accept()
}

async function joinVisibleGroupRooms (socket) {
  let user = socket.request && socket.request.user
  if (!user) return

  // resolveVisibleGroups needs role.isAdmin/isAgent — neither the
  // session-deserialized nor the token-authenticated user has `role`
  // populated at this point (both resolve it lazily via the global roles
  // cache elsewhere), so populate it explicitly here.
  if (!user.role || typeof user.role.isAdmin === 'undefined') {
    user = await user.populate('role')
  }

  const { resolveVisibleGroups } = require('./helpers/visibleGroups')
  const { groupRoom } = require('./socketio/ticketSocket')
  const groups = await resolveVisibleGroups(user)
  groups.forEach(gid => socket.join(groupRoom(gid)))
}

module.exports = socketServer

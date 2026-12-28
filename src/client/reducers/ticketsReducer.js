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
 *  Updated:    4/1/19 2:02 AM
 *  Copyright (c) 2014-2019. All rights reserved.
 */

import { fromJS, List } from 'immutable'
import { handleActions } from 'redux-actions'
import {
  FETCH_TICKET_TYPES,
  FETCH_PRIORITIES,
  FETCH_STATUS
} from 'actions/types'

const initialState = {
  ticketStatuses: List([]),
  loadingTicketTypes: false,
  types: List([]),
  priorities: List([])
}

const reducer = handleActions(
  {
    [FETCH_TICKET_TYPES.PENDING]: state => {
      return {
        ...state,
        loadingTicketTypes: true
      }
    },

    [FETCH_TICKET_TYPES.SUCCESS]: (state, action) => {
      return {
        ...state,
        loadingTicketTypes: false,
        types: fromJS(action.response.ticketTypes),
        priorities: fromJS(action.response.priorities)
      }
    },

    [FETCH_STATUS.PENDING]: state => {
      return {
        ...state
      }
    },

    [FETCH_STATUS.SUCCESS]: (state, action) => {
      return {
        ...state,
        ticketStatuses: fromJS(action.response.status)
      }
    },

    [FETCH_PRIORITIES.SUCCESS]: (state, action) => {
      return {
        ...state,
        priorities: fromJS(action.response.priorities)
      }
    }
  },
  initialState
)

export default reducer

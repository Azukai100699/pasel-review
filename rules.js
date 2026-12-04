'use strict';
/*
  The decision rule, as pure functions with no database and no clock.

  A submission is decided by a MAJORITY OF THE CURRENT BOARD (more than half of the active directors).
  Three directors: two of three. Four directors: three of four. One director: that director.

  - Only votes from directors who are on the board right now count.
  - Each director counts once.
  - Whichever side first reaches the majority wins; the two sides can never both reach it.
  - If nobody can reach a majority any more (for example 1 approve and 1 deny on a board of two), the
    submission is "stalled": it stays pending and needs the board to change.
*/

function required(boardSize) {
  return Math.floor(boardSize / 2) + 1;
}

/**
 * @param {number[]} boardIds   ids of the directors on the board now
 * @param {{directorId:number, choice:string}[]} votes
 */
function evaluate(boardIds, votes) {
  const board = new Set(boardIds);
  const seen = new Set();
  let approve = 0;
  let deny = 0;
  for (const v of votes || []) {
    if (!v || !board.has(v.directorId) || seen.has(v.directorId)) continue;
    if (v.choice !== 'approve' && v.choice !== 'deny') continue;
    seen.add(v.directorId);
    if (v.choice === 'approve') approve += 1;
    else deny += 1;
  }
  const size = board.size;
  const need = required(size);
  const outstanding = size - approve - deny;
  let status = 'pending';
  if (size > 0) {
    if (approve >= need) status = 'approved';
    else if (deny >= need) status = 'denied';
  }
  const canApprove = status === 'pending' && approve + outstanding >= need;
  const canDeny = status === 'pending' && deny + outstanding >= need;
  const stalled = size > 0 && status === 'pending' && !canApprove && !canDeny;
  return { status, approve, deny, outstanding, boardSize: size, required: need, cast: approve + deny, stalled };
}

module.exports = { required, evaluate };

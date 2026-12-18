// Missão de parar no Rival (Parte 5, decisão de 17/12): não entra. O Rival
// compara placar e copia o desafio para quem aceita; numa missão de parar isso
// viraria um limite de consumo dito pelo sistema («mínimo 3 cigarros»).
// Frase PROPOSTA para o sim do dono do projeto.
const RIVAL_NO_STOP_MESSAGE = 'Missão de parar não entra no Rival.';
const RIVAL_NO_STOP_CODE = 'rival_no_stop';

function isStopMission(mission) {
  return Boolean(mission) && mission.direction === 'menos';
}

module.exports = { RIVAL_NO_STOP_MESSAGE, RIVAL_NO_STOP_CODE, isStopMission };

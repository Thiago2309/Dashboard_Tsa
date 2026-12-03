-- Agrega a "clientes" la comisión (% o monto fijo en efectivo) que se descuenta a los
-- invitados (dueños externos de camión/maquinaria) en los viajes/rentas de ese cliente.
-- Prioridad en el cálculo (ver Services/BD/CxPService.ts): si hay %, se usa el %; si no,
-- se usa el monto fijo; si ninguno está capturado, se usa el % de participación propio
-- del invitado, igual que antes.
alter table clientes
    add column if not exists comision_invitado_porcentaje numeric default 0,
    add column if not exists comision_invitado_monto numeric default 0;

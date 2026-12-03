import { supabase } from '../superbase.service';
import { fetchAllRows } from './supabasePagination';
import { extraerM3ManualDeObservaciones } from './m3ManualUtil';

export interface Viaje {
    id?: number;
    id_cliente: number | null;
    cliente_nombre?: string;
    fecha: string;
    folio_bco: string;
    folio: string;
    origen?: string;
    destino?: string;
    id_precio_origen_destino: number | null;
    id_material: number | null;
    material_nombre?: string;
    id_m3: number | null;
    m3_nombre?: string;
    caphrsviajes: number | null;
    id_operador?: number | null;
    operador_nombre?: string; 
    id_invitado?: string | null;
    invitado_nombre?: string; 
    en_renta: boolean;
    horas_renta: number | null;
    horario?: string; 
    numero_viaje?: number | null;
    cantidad_viajes?: number | null;
    total_materia?: number | null;
    // Precio (flete y material) con el que se calculó el viaje. Se congela al crearlo para que un
    // cambio de precio en Origen-Destino no altere los viajes anteriores (ver INC-0025).
    precio_unidad_viaje?: number | null;
    precio_materia_viaje?: number | null;
    observaciones?: string | null;
    estatus?: EstatusViaje | null;
}

// Importe de flete de un viaje: precio × m3 × (horas de renta | cantidad de viajes | 1).
// Es la misma regla que se usa al capturar, en logística y en la carga masiva.
export const calcularImporteFlete = (precio_unidad: number, metros_cubicos: number, viaje: { en_renta?: boolean | null; horas_renta?: number | null; cantidad_viajes?: number | null }): number => {
    if (viaje.en_renta && viaje.horas_renta) return precio_unidad * metros_cubicos * viaje.horas_renta;
    if (viaje.cantidad_viajes && viaje.cantidad_viajes > 0) return precio_unidad * metros_cubicos * viaje.cantidad_viajes;
    return precio_unidad * metros_cubicos;
};

// Importe de material de un viaje: precio × m3 × cantidad de viajes (si la tiene). Misma regla
// que el flete, pero sin el multiplicador de horas de renta (el material no se maneja por hora).
export const calcularImporteMaterial = (precio_materia: number, metros_cubicos: number, viaje: { cantidad_viajes?: number | null }): number => {
    if (viaje.cantidad_viajes && viaje.cantidad_viajes > 0) return precio_materia * metros_cubicos * viaje.cantidad_viajes;
    return precio_materia * metros_cubicos;
};

// Estatus que ya no se recalculan: lo facturado o pagado se respeta tal cual quedó (igual que en
// origenDestinoService.ts).
const ESTATUS_PROTEGIDOS_RECALCULO = ['facturado', 'pagado'];

export interface ResultadoRecalculoViajes {
    revisados: number;
    actualizados: number;
    protegidos: number;
}

// Recalcula flete y material de TODOS los viajes ya capturados, usando los precios ya
// congelados en cada uno (precio_unidad_viaje / precio_materia_viaje) y el M3 (del catálogo o
// manual, anotado en Observaciones) — es el mismo cálculo que se aplica al editar y guardar un
// viaje, pero para todos a la vez. Sirve para corregir retroactivamente viajes capturados antes
// de un fix en la fórmula (ej. el material no se multiplicaba por la Cantidad de Viajes). No
// cambia los precios ni agrega material a viajes que nunca lo cobraron, y respeta los viajes
// facturados/pagados.
export const recalcularTotalesTodosLosViajes = async (): Promise<ResultadoRecalculoViajes> => {
    const [viajes, { data: m3Data, error: errorM3 }] = await Promise.all([
        fetchAllRows<{
            id: number;
            id_m3: number | null;
            en_renta: boolean | null;
            horas_renta: number | null;
            cantidad_viajes: number | null;
            caphrsviajes: number | null;
            precio_unidad_viaje: number | null;
            precio_materia_viaje: number | null;
            total_materia: number | null;
            observaciones: string | null;
            estatus: string | null;
        }>((sb, from, to) =>
            sb.from('viajes')
              .select('id, id_m3, en_renta, horas_renta, cantidad_viajes, caphrsviajes, precio_unidad_viaje, precio_materia_viaje, total_materia, observaciones, estatus')
              .range(from, to)
        ),
        supabase.from('m3').select('id, metros_cubicos')
    ]);

    if (errorM3) throw errorM3;

    const m3PorId = new Map((m3Data || []).map((m: any) => [m.id, Number(m.metros_cubicos) || 0]));

    const protegidos = viajes.filter(v => ESTATUS_PROTEGIDOS_RECALCULO.includes((v.estatus || '').toLowerCase()));
    const aRecalcular = viajes.filter(v => !ESTATUS_PROTEGIDOS_RECALCULO.includes((v.estatus || '').toLowerCase()));

    const cambios = aRecalcular
        .map(v => {
            const metrosCubicos = v.id_m3 ? m3PorId.get(v.id_m3) || 0 : extraerM3ManualDeObservaciones(v.observaciones) || 0;
            if (metrosCubicos <= 0) return null;

            const cambio: { id: number; caphrsviajes?: number; total_materia?: number } = { id: v.id };

            const precioUnidad = v.precio_unidad_viaje || 0;
            if (precioUnidad > 0) {
                const nuevoFlete = Number(calcularImporteFlete(precioUnidad, metrosCubicos, v).toFixed(2));
                if (Math.abs(nuevoFlete - (v.caphrsviajes || 0)) >= 0.01) cambio.caphrsviajes = nuevoFlete;
            }

            // Solo se recalcula el material si el viaje ya lo cobraba (no se le agrega a uno que no lo tenía).
            const precioMateria = v.precio_materia_viaje || 0;
            if (precioMateria > 0 && (v.total_materia || 0) > 0) {
                const nuevoMaterial = Number(calcularImporteMaterial(precioMateria, metrosCubicos, v).toFixed(2));
                if (Math.abs(nuevoMaterial - (v.total_materia || 0)) >= 0.01) cambio.total_materia = nuevoMaterial;
            }

            return Object.keys(cambio).length > 1 ? cambio : null;
        })
        .filter((c): c is { id: number; caphrsviajes?: number; total_materia?: number } => c !== null);

    const TANDA = 25;
    for (let i = 0; i < cambios.length; i += TANDA) {
        const resultados = await Promise.all(
            cambios.slice(i, i + TANDA).map(({ id, ...cambio }) => supabase.from('viajes').update(cambio).eq('id', id))
        );
        const fallo = resultados.find(r => r.error);
        if (fallo?.error) throw fallo.error;
    }

    return { revisados: viajes.length, actualizados: cambios.length, protegidos: protegidos.length };
};

// Flujo de facturación del viaje: se define después de creado, así que puede
// quedar vacío (null) hasta que alguien lo avance manualmente.
export type EstatusViaje = 'estimado' | 'aprobado' | 'facturado' | 'pagado';

// Helper function to transform Supabase response to Viaje interface
const transformViajeData = (data: any): Viaje => ({
    id: data.id,
    id_cliente: data.id_cliente,
    cliente_nombre: data.clientes?.cliente_nombre || '',
    fecha: data.fecha,
    folio_bco: data.folio_bco,
    folio: data.folio,
    origen: data.precio_origen_destino?.origen || '',
    destino: data.precio_origen_destino?.destino || '',
    id_precio_origen_destino: data.id_precio_origen_destino,
    id_material: data.id_material,
    material_nombre: data.material?.material_nombre || '',
    id_m3: data.id_m3,
    m3_nombre: data.m3?.m3_nombre || '',
    caphrsviajes: data.caphrsviajes,
    id_operador: data.id_operador,
    operador_nombre: data.operador?.nombre || '',
    id_invitado: data.id_invitado || null,
    invitado_nombre: data.invitados?.empresa || '',
    en_renta: data.en_renta || false,
    horas_renta: data.horas_renta,
    horario: 'D',
    numero_viaje: data.numero_viaje || null,
    cantidad_viajes: data.cantidad_viajes || null,
    total_materia: data.total_materia || null,
    precio_unidad_viaje: data.precio_unidad_viaje ?? null,
    precio_materia_viaje: data.precio_materia_viaje ?? null,
    observaciones: data.observaciones || null,
    estatus: data.estatus || null
});

export const fetchViajes = async (): Promise<Viaje[]> => {
    try {
        return await fetchAllRows<Viaje>((sb, from, to) =>
            sb.from('fetch_viajes')
              .select('*')
              .order('id', { ascending: false })
              .range(from, to)
        );
    } catch (error) {
        console.error('Error fetching viajes:', error);
        throw error;
    }
};

// La vista `fetch_viajes` no siempre trae los ids crudos (id_cliente, id_material, etc.),
// solo los nombres ya resueltos para mostrar en la tabla. Para editar necesitamos los ids
// reales, así que se leen directo de la tabla `viajes`, que es la misma que usan
// createViaje/updateViaje.
export const fetchViajeById = async (id: number): Promise<Viaje> => {
    const { data, error } = await supabase
        .from('viajes')
        .select('*')
        .eq('id', id)
        .single();

    if (error) {
        console.error('Error fetching viaje por id:', error);
        throw error;
    }

    return data as Viaje;
};

export const createViaje = async (viaje: Omit<Viaje, 'id'>): Promise<Viaje> => {
    const { data, error } = await supabase
        .from('viajes')
        .insert([viaje])
        .select('*')
        .single();

    if (error) {
        console.error('Error creating viaje:', error);
        throw error;
    }

    return transformViajeData(data);
};

// Nota: la cuenta por pagar del invitado ya no se acumula aquí de forma incremental.
// Su saldo se recalcula dinámicamente a partir de los viajes vinculados y su
// porcentaje de participación cada vez que se consulta (ver fetchCuentasInvitado en
// CxPService.ts), igual que el saldo de Cuentas por Cobrar se recalcula desde los
// viajes del cliente. Esto evita que la cuenta quede desactualizada si el % del
// invitado se define después, o si el viaje no trae montos al momento de crearse.

export const updateViaje = async (viaje: Viaje): Promise<Viaje> => {
    const { data, error } = await supabase
        .from('viajes')
        .update({
            id_cliente: viaje.id_cliente,
            fecha: viaje.fecha,
            folio_bco: viaje.folio_bco,
            folio: viaje.folio,
            id_precio_origen_destino: viaje.id_precio_origen_destino,
            id_material: viaje.id_material,
            id_m3: viaje.id_m3,
            caphrsviajes: viaje.caphrsviajes,
            id_operador: viaje.id_operador,
            id_invitado: viaje.id_invitado,
            en_renta: viaje.en_renta,
            horas_renta: viaje.horas_renta,
            horario: viaje.horario,
            numero_viaje: viaje.numero_viaje,
            cantidad_viajes: viaje.cantidad_viajes,
            total_materia: viaje.total_materia,
            precio_unidad_viaje: viaje.precio_unidad_viaje,
            precio_materia_viaje: viaje.precio_materia_viaje,
            observaciones: viaje.observaciones,
            estatus: viaje.estatus
        })
        .eq('id', viaje.id)
        .select('*')
        .single();

    if (error) {
        console.error('Error updating viaje:', error);
        throw error;
    }

    return transformViajeData(data);
};

export const deleteViaje = async (id: number): Promise<void> => {
    const { error } = await supabase
        .from('viajes')
        .delete()
        .eq('id', id);

    if (error) {
        console.error('Error deleting viaje:', error);
        throw error;
    }
};

// New helper functions to fetch dropdown options
export const fetchClientes = async (): Promise<{ id: number; empresa: string }[]> => {
    const { data, error } = await supabase.from('clientes').select('id, empresa').eq('estatus', 1); // solo clientes Activos
    if (error) throw error;
    return data || [];
};

export const fetchPreciosOrigenDestino = async (): Promise<{ id: number; label: string; origen: string; destino: string; precio_unidad: number; precio_materia?: number }[]> => {
    const { data, error } = await supabase.from('precio_origen_destino').select('id, nombreorigen, nombredestino, precio_unidad, precio_materia').eq('status', true);
    if (error) throw error;
    return data?.map(item => ({
        id: item.id,
        label: `${item.nombreorigen} - ${item.nombredestino}`,
        origen: item.nombreorigen,
        destino: item.nombredestino,
        precio_unidad: item.precio_unidad,
        precio_materia: item.precio_materia ?? 0
    })) || [];
};


export const fetchMateriales = async (): Promise<{ id: number; nombre: string }[]> => {
    const { data, error } = await supabase.from('material').select('id, nombre');
    if (error) throw error;
    return data || [];
};

export const fetchM3 = async (): Promise<{ id: number; nombre: string; metros_cubicos: number }[]> => {
    const { data, error } = await supabase.from('m3').select('id, nombre, metros_cubicos');
    if (error) throw error;
    return data || [];
};

//obtener los viajes de los clientes cargados, para el resuemn de CXC
// No incluye los viajes en estatus "pagado": ya se facturaron y se cobraron,
// así que no deben seguir apareciendo en lo que el cliente todavía debe.
export const fetchViajesPorCliente = async (id_cliente: number): Promise<any[]> => {
    const { data, error } = await supabase
        .from('viajes')
        .select(`
            id,
            fecha,
            folio_bco,
            folio,
            caphrsviajes,
            total_materia,
            estatus
        `)
        .eq('id_cliente', id_cliente)
        // ojo: usar .neq('estatus', 'pagado') excluiría también los viajes con estatus
        // NULL (la mayoría, mientras no se les asigne uno), porque en SQL "NULL <> 'pagado'"
        // no es verdadero. Por eso se listan explícitamente los valores que sí se deben
        // incluir en vez de excluir solo "pagado".
        .or('estatus.is.null,estatus.eq.estimado,estatus.eq.aprobado,estatus.eq.facturado')
        .order('fecha', { ascending: false });

    if (error) throw error;

    return data || [];
};

//obtener los viajes vinculados a un invitado, para el resumen de CxP
export const fetchViajesPorInvitado = async (id_invitado: number): Promise<any[]> => {
    const { data, error } = await supabase
        .from('viajes')
        .select(`
            id,
            fecha,
            folio_bco,
            folio,
            caphrsviajes,
            total_materia
        `)
        .eq('id_invitado', String(id_invitado))
        .order('fecha', { ascending: false });

    if (error) throw error;

    return data || [];
};

export const fetchOperadores = async (): Promise<{id: number; nombre: string}[]> => {
    const { data, error } = await supabase
        .from('operador')
        .select('id, nombre');
    if (error) throw error;
    return data || [];
};

export const fetchInvitados = async (): Promise<{ id: number; empresa: string }[]> => {
    const { data, error } = await supabase
        .from('invitados')
        .select('id, empresa')
        .eq('estatus', 1); // Solo activos
    
    if (error) throw error;
    return data || [];
};

// Revisa cuáles de los folios recibidos ya existen en la base de datos (para la carga masiva,
// en lugar de checar uno por uno como hace checkFolioExists).
export const checkFoliosExisten = async (folios: string[]): Promise<Set<string>> => {
    if (folios.length === 0) return new Set();
    const { data, error } = await supabase
        .from('viajes')
        .select('folio')
        .in('folio', folios);

    if (error) {
        console.error('Error al verificar folios:', error);
        throw error;
    }

    return new Set((data || []).map(d => d.folio));
};

// Inserta varios viajes de una sola vez (carga masiva desde Excel).
export const createViajesBulk = async (viajes: Omit<Viaje, 'id'>[]): Promise<Viaje[]> => {
    if (viajes.length === 0) return [];
    const { data, error } = await supabase
        .from('viajes')
        .insert(viajes)
        .select('*');

    if (error) {
        console.error('Error en la carga masiva de viajes:', error);
        throw error;
    }

    return (data || []).map(transformViajeData);
};

export interface ViajeIdentificado {
    id: number;
    folio: string | null;
    folio_bco: string | null;
    estatus: EstatusViaje | null;
}

// Busca viajes por Folio y/o Folio BCO (usado al re-subir el Excel exportado
// de Estimaciones, para ubicar a qué viaje corresponde cada fila).
export const fetchViajesPorIdentificadores = async (folios: string[], foliosBco: string[]): Promise<ViajeIdentificado[]> => {
    const encontrados = new Map<number, ViajeIdentificado>();

    if (folios.length > 0) {
        const { data, error } = await supabase
            .from('viajes')
            .select('id, folio, folio_bco, estatus')
            .in('folio', folios);
        if (error) throw error;
        (data || []).forEach(v => encontrados.set(v.id, v));
    }

    if (foliosBco.length > 0) {
        const { data, error } = await supabase
            .from('viajes')
            .select('id, folio, folio_bco, estatus')
            .in('folio_bco', foliosBco);
        if (error) throw error;
        (data || []).forEach(v => encontrados.set(v.id, v));
    }

    return Array.from(encontrados.values());
};

// Actualiza el estatus de varios viajes a la vez (usado desde Estimaciones,
// donde se seleccionan varios viajes de un cliente y se cambian de golpe).
export const updateViajesEstatusBulk = async (ids: number[], estatus: EstatusViaje): Promise<void> => {
    if (ids.length === 0) return;
    const { error } = await supabase
        .from('viajes')
        .update({ estatus })
        .in('id', ids);

    if (error) {
        console.error('Error actualizando el estatus de los viajes:', error);
        throw error;
    }
};

// Antes se usaba .maybeSingle(): en cuanto un folio ya estaba repetido 2 o más veces en la BD,
// Supabase regresaba error ("multiple rows") y la función respondía false, por lo que la
// alerta de duplicado dejaba de salir justo en los folios que más se repetían.
// Ahora se pide como máximo 1 fila (limit) y se compara sin espacios a los lados.
// `excluirId` permite usarla al editar un viaje sin que choque consigo mismo.
export const checkFolioExists = async (folio: string, excluirId?: number | null): Promise<boolean> => {
    const folioLimpio = (folio || '').trim();
    if (!folioLimpio) return false;
    try {
        let query = supabase
            .from('viajes')
            .select('id')
            .eq('folio', folioLimpio);
        if (excluirId) query = query.neq('id', excluirId);

        const { data, error } = await query.limit(1);

        if (error) {
            console.error('Error al verificar folio:', error);
            return false;
        }

        return (data || []).length > 0;
    } catch (error) {
        console.error('Error al verificar folio:', error);
        return false;
    }
};
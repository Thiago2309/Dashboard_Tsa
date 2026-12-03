import { supabase } from '../superbase.service';
import { crearCuentaInicialParaCliente } from './cuentasPorCobrarService';

export type EtiquetaCliente = 'camion' | 'maquinaria';

export interface Cliente {
    id?: number;
    empresa: string;
    contacto: string;
    telefono?: string;
    tipo_cliente?: 'Efectivo' | 'Facturado';
    rfc?: string;
    direccion?: string;
    metodo_pago?: 'Efectivo' | 'Transferencia';
    uso_cfdi?: string;
    regimen_fiscal?: string;
    // Código postal REAL registrado ante el SAT para el RFC de este cliente
    // (domicilio fiscal del receptor). El SAT lo exige en cada CFDI 4.0 y
    // debe coincidir con su Constancia de Situación Fiscal, no con el
    // domicilio comercial/de entrega.
    codigo_postal?: string;
    obra?: string;
    porcentaje_administrativo?: number;
    // Comisión que se descuenta a los invitados (dueños de camión/maquinaria externos) en los
    // viajes/rentas de ESTE cliente. Prioridad: si hay %, se usa el % sobre el monto del viaje;
    // si no hay % (0 o vacío), se usa el monto fijo en efectivo. Si ninguno está capturado, se
    // sigue usando el porcentaje_participacion propio del invitado (ver invitadosService.ts).
    comision_invitado_porcentaje?: number;
    comision_invitado_monto?: number;
    estatus?: number; // 1 = Activo, 0 = Inactivo
    etiquetas?: EtiquetaCliente[]; // Camion (viajes) y/o Maquinaria (renta_maquinaria)
}

// Helper function to transform Supabase response to Cliente interface
const transformClienteData = (data: any): Cliente => ({
    id: data.id,
    empresa: data.empresa,
    contacto: data.contacto,
    telefono: data.telefono || '-',
    tipo_cliente: data.tipo_cliente || '-',
    rfc: data.rfc || '-',
    direccion: data.direccion || '-',
    metodo_pago: data.metodo_pago || '-',
    uso_cfdi: data.uso_cfdi || '-',
    regimen_fiscal: data.regimen_fiscal || '-',
    codigo_postal: data.codigo_postal || '-',
    obra: data.obra || '-',
    porcentaje_administrativo: data.porcentaje_administrativo ?? 0,
    comision_invitado_porcentaje: data.comision_invitado_porcentaje ?? 0,
    comision_invitado_monto: data.comision_invitado_monto ?? 0,
    estatus: data.estatus ?? 1, // Default to 0 if not provided
    etiquetas: data.etiquetas || [],
});

// Obtener todos los registros de Clientes
export const fetchClientes = async (): Promise<Cliente[]> => {
    const { data, error } = await supabase
        .from('clientes') // Nombre de la tabla
        .select('*');

    if (error) {
        console.error('Error fetching Clientes:', error);
        throw error;
    }

    return (data || []).map(cliente => ({
        ...cliente,
        nombre: cliente.empresa,
        empresa: cliente.empresa,
        porcentaje_administrativo: cliente.porcentaje_administrativo || 0,
        etiquetas: cliente.etiquetas || []
    }));
};

// Para las Notas
export const fetchClientesNotes = async (): Promise<{ id: number; empresa: string }[]> => {
    const { data, error } = await supabase.from('clientes').select('id, empresa').eq('estatus', 1); // solo clientes Activos
    if (error) throw error;
    return data || [];
};

// Crear un nuevo registro de Cliente
export const createCliente = async (cliente: Omit<Cliente, 'id'>): Promise<Cliente> => {
    const { data, error } = await supabase
        .from('clientes')
        .insert([cliente])
        .select('*')
        .single();

    if (error) {
        console.error('Error creating Cliente:', error);
        throw error;
    }

    // Crear cuenta por cobrar automáticamente
    try {
        await crearCuentaInicialParaCliente(data.id, data.empresa);
    } catch (error) {
        console.error('Error al crear cuenta inicial:', error);
        // Puedes decidir si quieres lanzar el error o solo loguearlo
    }

    return transformClienteData(data);
};

// Actualizar un registro de Cliente
export const updateCliente = async (cliente: Cliente): Promise<Cliente> => {
    const { data, error } = await supabase
        .from('clientes')
        .update({
            empresa: cliente.empresa,
            contacto: cliente.contacto,
            telefono: cliente.telefono,
            tipo_cliente: cliente.tipo_cliente,
            rfc: cliente.rfc,
            direccion: cliente.direccion,
            metodo_pago: cliente.metodo_pago,
            uso_cfdi: cliente.uso_cfdi,
            regimen_fiscal: cliente.regimen_fiscal,
            codigo_postal: cliente.codigo_postal,
            obra: cliente.obra,
            porcentaje_administrativo: cliente.porcentaje_administrativo,
            comision_invitado_porcentaje: cliente.comision_invitado_porcentaje,
            comision_invitado_monto: cliente.comision_invitado_monto,
            estatus: cliente.estatus,
            etiquetas: cliente.etiquetas || []
        })
        .eq('id', cliente.id)
        .select('*')
        .single();

    if (error) {
        console.error('Error updating Cliente:', error);
        throw error;
    }

    return transformClienteData(data);
};

// Eliminar un registro de Cliente
export const deleteCliente = async (id: number): Promise<void> => {
    const { error } = await supabase
        .from('clientes')
        .delete()
        .eq('id', id);

    if (error) {
        console.error('Error deleting Cliente:', error);
        throw error;
    }
};
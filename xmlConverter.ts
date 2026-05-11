import { js2xml } from 'xml-js';

export interface RojosoftConfig {
  planta: string;
  cliente: string;
  comprobante: string;
  puntoVenta: string;
  nroComprobante: string;
  ordenCompra: string; // Integration Key
  facturaAfe: string; // ID de vinculacion
  facturaCuerpoAfe: string; // ID de vinculacion cuerpo
  tipoComprobanteCAI: number;
  idTablaWS: string;
  centroCosto1: string;
  centroCosto2: string;
  porcentaje1: number;
  porcentaje2: number;
  moneda: string;
  condicionPago: string;
  cotizacion?: number;
  flow: 'A' | 'B';
}

// Helper to format dates for Rojosoft (YYYY-MM-DDTHH:MM:SS)
const formatDate = (dateStr: string) => {
  if (!dateStr) return new Date().toISOString().split('T')[0] + 'T00:00:00';
  // Attempt to isolate YYYY-MM-DD if ISO string with time was passed
  const baseDate = dateStr.split('T')[0];
  return `${baseDate}T00:00:00`;
};

export function jsonToRojosoftSoapXml(jsonData: any, config: RojosoftConfig) {
  const letra = jsonData.cabecera.tipo?.includes('A') ? 'A' : (jsonData.cabecera.tipo?.includes('B') ? 'B' : 'C');
  const fecha = formatDate(jsonData.cabecera.fecha);
  const cotizacion = config.cotizacion || 1;
  const moneda = config.moneda || 'PE';

  if (config.flow === 'A') {
    // serviceCuentaCorriente (Factura de Servicios)
    const xmlObj = {
      'soap:Envelope': {
        '_attributes': { 'xmlns:soap': 'http://schemas.xmlsoap.org/soap/envelope/' },
        'soap:Header': {
          'AuthenticationHeader': {
            '_attributes': { 'xmlns': 'http://www.rojosoft.com/webservice/serviceCuentaCorriente/' },
            'Username': 'theeye',
            'Password': 'theeye'
          }
        },
        'soap:Body': {
          'Insertar': {
            '_attributes': { 'xmlns': 'http://www.rojosoft.com/webservice/serviceCuentaCorriente/' },
            'recCuentaCorriente': {
              IDTabla: 0,
              IDTablaOrigen: 0,
              ExportacionContrato: 0,
              CuentaCorriente: 0,
              Planta: config.planta,
              Cliente: config.cliente,
              ClienteIVA: config.cliente,
              Comprobante: config.comprobante,
              NroComprobante: config.puntoVenta + config.nroComprobante,
              TipoComprobanteCAI: config.tipoComprobanteCAI || 1,
              Letra: letra,
              NroInterno: 0,
              Detalle: `FACTURA SERVICIO ${jsonData.cabecera.razon_social_emisor || ''}`.substring(0, 100),
              FechaOrigen: fecha,
              Fecha: fecha,
              FechaContable: fecha,
              Moneda: moneda,
              CotizacionMoneda: cotizacion,
              ImporteGravado: jsonData.totales.neto_gravado || 0,
              ImporteNoGravado: jsonData.totales.no_gravado || 0,
              ImporteIVA: (jsonData.totales.iva_21 || 0) + (jsonData.totales.iva_105 || 0),
              ImportePercepcion: jsonData.totales.percepciones || 0,
              ImporteNeto: jsonData.totales.total || 0,
              Afecta: 'eaCCNoAfecta',
              DC: 1,
              Modulo: 'mCtaCte',
              Estado: 'FI',
              CuentaCorrienteCuerpos: {
                typCuentaCorrienteCuerpo: {
                  Descripcion: '',
                  Moneda: moneda,
                  CotizacionMoneda: cotizacion,
                  ImporteGravado: jsonData.totales.neto_gravado || 0,
                  ImporteNoGravado: jsonData.totales.no_gravado || 0,
                  ImporteIVA: (jsonData.totales.iva_21 || 0) + (jsonData.totales.iva_105 || 0),
                  AlicuotaIVA: jsonData.detalle?.[0]?.alicuota_iva || 21.00,
                  ImportePercepcion: jsonData.totales.percepciones || 0,
                  AlicuotaPercepcion: 3.00,
                  ImporteNeto: jsonData.totales.total || 0
                }
              },
              CuentaCorrienteCentroCostos: {
                typCuentaCorrienteCentroCosto: [
                  {
                    CuentaCorriente: 0,
                    CentroCosto: config.centroCosto1,
                    Porcentaje: config.porcentaje1
                  },
                  ...(config.porcentaje2 > 0 ? [{
                    CuentaCorriente: 0,
                    CentroCosto: config.centroCosto2,
                    Porcentaje: config.porcentaje2
                  }] : [])
                ]
              }
            },
            IDTablaWS: config.idTablaWS,
            CopiaClienteDestino: false
          }
        }
      }
    };
    return js2xml(xmlObj, { compact: true, spaces: 2 });
  } else {
    // servicefactura (Factura de Compra / Artículos)
    
    // Calculate totals exactly from bodies first to ensure perfect match with cabecera
    let sumGravadoCuerpos = 0;
    let sumIvaCuerpos = 0;

    const cuerpos = jsonData.detalle?.map((item: any, i: number) => {
      const gravado = item.total || 0;
      const alicuotaIva = item.alicuota_iva !== undefined ? item.alicuota_iva : 21.0;
      const iva = parseFloat((gravado * alicuotaIva / 100).toFixed(2));
      const neto = parseFloat((gravado + iva).toFixed(2));

      sumGravadoCuerpos += gravado;
      sumIvaCuerpos += iva;

      return {
        Articulo: item.codigo_articulo || '0001',
        ArticuloPrecio: '117862',
        Cantidad: item.cantidad || 1,
        Precio: item.precio || 0,
        Costo: item.precio || 0,
        Moneda: moneda,
        CotizacionMoneda: cotizacion,
        ImporteGravado: Number(gravado.toFixed(2)),
        AlicuotaIVA: alicuotaIva,
        ImporteIVA: iva,
        AlicuotaPercepcionDGR: 0,
        ImportePercepcionDGR: 0,
        ImporteNeto: neto,
        FacturaAfe: config.facturaAfe || 0,
        FacturaCuerpoAfe: config.facturaCuerpoAfe || 0,
        CantidadAfectar: (config.facturaAfe && config.facturaCuerpoAfe) ? (item.cantidad || 1) : 0,
        ActualizaCtaCte: 1,
        Orden: i + 1
      };
    }) || [];

    const cabeceraGravado = sumGravadoCuerpos > 0 ? Number(sumGravadoCuerpos.toFixed(2)) : (jsonData.totales.neto_gravado || 0);
    const cabeceraIva = sumIvaCuerpos > 0 ? Number(sumIvaCuerpos.toFixed(2)) : ((jsonData.totales.iva_21 || 0) + (jsonData.totales.iva_105 || 0));
    const cabeceraPerc = jsonData.totales.percepciones || 0;
    const cabeceraNoGravado = jsonData.totales.no_gravado || 0;
    const cabeceraNeto = Number((cabeceraGravado + cabeceraIva + cabeceraPerc + cabeceraNoGravado).toFixed(2));

    const xmlObj = {
      'soap:Envelope': {
        '_attributes': { 'xmlns:soap': 'http://schemas.xmlsoap.org/soap/envelope/' },
        'soap:Header': {
          'AuthenticationHeader': {
            '_attributes': { 'xmlns': 'http://www.rojosoft.com/webservice/servicefactura/' },
            'Username': 'theeye',
            'Password': 'theeye'
          }
        },
        'soap:Body': {
          'Insertar': {
            '_attributes': { 'xmlns': 'http://www.rojosoft.com/webservice/servicefactura/' },
            'recFactura': {
              Letra: letra,
              Comprobante: config.comprobante,
              NegocioTipo: 'COF',
              Planta: config.planta,
              Cliente: config.cliente,
              CondicionPago: config.condicionPago || '0001',
              NumeroComprobante: config.puntoVenta + config.nroComprobante,
              ListaPrecio: '0001',
              Moneda: moneda,
              CotizacionMoneda: cotizacion,
              DiasVencimiento: 30,
              FechaOrigen: fecha,
              FechaVencimiento: fecha,
              FechaContable: fecha,
              Estado: 'FI',
              NumeradorPreimpreso: 'FCOM',
              ImporteGravado: cabeceraGravado,
              ImporteNoGravado: cabeceraNoGravado,
              ImporteIVA: cabeceraIva,
              ImportePercepcionDGR: cabeceraPerc,
              ImporteNeto: cabeceraNeto,
              TipoTrans: 'CA',
              Zona: '0001',
              TipoComprobanteCAI: config.tipoComprobanteCAI || 1,
              CotizacionMonedaCC: cotizacion,
              FacturaCuerpos: {
                typFacturaCuerpo: cuerpos
              },
              FacturaCentroCostos: {
                typFacturaCentroCosto: {
                  CentroCosto: config.centroCosto1,
                  Porcentaje: config.porcentaje1,
                  Importe: Number((cabeceraGravado * config.porcentaje1 / 100).toFixed(2))
                }
              },
              FacturaImpuestos: {
                typFacturaImpuesto: [
                  {
                    Provincia: 'B',
                    ImporteBase: cabeceraGravado,
                    AlicuotaPercepcion: 0,
                    ImportePercepcion: 0
                  }
                ]
              },
              FacturaCondicionPagos: {
                typFacturaCondicionPago: {
                  IDTabla: 0,
                  Factura: 0,
                  Porcentaje: 100,
                  Importe: cabeceraNeto,
                  Fecha: fecha
                }
              }
            },
            IDTablaWS: config.idTablaWS
          }
        }
      }
    };
    return js2xml(xmlObj, { compact: true, spaces: 2 });
  }
}

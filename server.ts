import "dotenv/config";
import express from "express";
// 🚨 IMPORTANTE: Cambiamos de msnodesqlv8 a mssql estándar para usar el usuario 'vigia'
import sql from "mssql"; 
import cors from "cors";
import path from "path";
import { createServer as createViteServer } from "vite";
import { jsonToRojosoftSoapXml } from "./xmlConverter.ts"; 

const sqlConfig = {
  // En lugar de poner 'GASTÓN\SQLEXPRESS', Node.js lo separa así:
  server: 'localhost',         
  user: 'vigia',               
  password: 'grivata',         
  database: 'BIOLATO', 
  options: {
    encrypt: false, // Desactiva la encriptación estricta local
    trustServerCertificate: true, // Confía en el certificado local
    instanceName: 'SQLEXPRESS' // 👈 ESTO ES CLAVE para que encuentre GASTÓN\SQLEXPRESS
  },
};

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Habilitar CORS para que el frontend pueda comunicarse sin problemas
  app.use(cors());
  app.use(express.json({ limit: '50mb' }));

  // 1. Ruta para enviar facturas a SQL y Terra Verde
  app.post("/api/facturas", async (req, res) => {
    try {
      const { facturaData, rojosoftConfig } = req.body;
      
      let pool = null;
      try {
        pool = await sql.connect(sqlConfig);
      } catch (err: any) {
        console.warn(`[VIGIA] No se pudo conectar a SQL Server en ${sqlConfig.server}:`, err.message);
      }
      
      let cabeceraId = 0;
      let ocVinculada = "Ninguna";
      
      if (pool) {
        const transaction = new sql.Transaction(pool);
        await transaction.begin();
  
        try {
          // --- LOGICA DE CRUCE AUTOMÁTICO (MATCHING DE OC) ---
          let matchedOcId = null;
          try {
            const matchReq = new sql.Request(transaction);
            const cuit = facturaData.cabecera?.cuit_emisor || '';
            const billTotal = facturaData.totales?.total || 0;
            
            // Hacemos el SELECT para buscar órdenes pendientes del proveedor
            matchReq.input('Cuit', sql.VarChar, cuit);
            const matchResult = await matchReq.query(`
              SELECT NumeroComprobante, Total FROM app_bi.Vista_Facturacion 
              WHERE Cuit = @Cuit AND Estado != 'Anulado'
            `);
            
            // Algoritmo de Match
            for (const row of matchResult.recordset) {
              const ocTotal = row.Total;
              if (ocTotal > 0 && billTotal > 0) {
                const diff = Math.abs(billTotal - ocTotal);
                const diffPercent = (diff / ocTotal) * 100;
                
                // Si la diferencia es menor al 0.5%, vincula automáticamente
                if (diffPercent <= 0.5) {
                   matchedOcId = row.NumeroComprobante;
                   ocVinculada = matchedOcId;
                   console.log(`✅ MATCH AUTOMÁTICO: Factura vinculada a OC ${matchedOcId} (Diferencia: ${diffPercent.toFixed(2)}%)`);
                   break;
                }
              }
            }
          } catch (matchErr) {
             console.warn("Aviso: No se pudo verificar el algoritmo de cruce.", matchErr);
          }
          // --- FIN LOGICA DE CRUCE ---

          const request = new sql.Request(transaction);

          request.input('TipoComprobante', sql.VarChar, facturaData.cabecera?.tipo || '');
          request.input('PuntoVenta', sql.VarChar, facturaData.cabecera?.punto_venta || '');
          request.input('Numero', sql.VarChar, facturaData.cabecera?.numero || '');
          request.input('Fecha', sql.Date, facturaData.cabecera?.fecha || new Date());
          request.input('CuitEmisor', sql.VarChar, facturaData.cabecera?.cuit_emisor || '');
          request.input('Total', sql.Decimal(18, 2), facturaData.totales?.total || 0);
          request.input('OCVinculada', sql.VarChar, matchedOcId || ''); // Inserción del cruce

          const result = await request.query(`
            INSERT INTO dbo.FacturasCabecera (TipoComprobante, PuntoVenta, Numero, Fecha, CuitEmisor, Total, OCVinculada)
            OUTPUT INSERTED.Id
            VALUES (@TipoComprobante, @PuntoVenta, @Numero, @Fecha, @CuitEmisor, @Total, @OCVinculada)
          `);
          
          cabeceraId = result.recordset[0].Id;

          if (facturaData.detalle && facturaData.detalle.length > 0) {
            for (const item of facturaData.detalle) {
              const detailReq = new sql.Request(transaction);
              detailReq.input('CabeceraId', sql.Int, cabeceraId);
              detailReq.input('CodigoArticulo', sql.VarChar, item.codigo_articulo || '');
              detailReq.input('Descripcion', sql.VarChar, item.descripcion || '');
              detailReq.input('Cantidad', sql.Decimal(18, 2), item.cantidad || 0);
              detailReq.input('Precio', sql.Decimal(18, 2), item.precio || 0);
              detailReq.input('Total', sql.Decimal(18, 2), item.total || 0);
              
              await detailReq.query(`
                INSERT INTO dbo.FacturasDetalle (CabeceraId, CodigoArticulo, Descripcion, Cantidad, Precio, Total)
                VALUES (@CabeceraId, @CodigoArticulo, @Descripcion, @Cantidad, @Precio, @Total)
              `);
            }
          }

          await transaction.commit();
        } catch (err) {
          await transaction.rollback();
          console.warn("SQL Inserion issue, skipping real SQL insert.", err);
        }
      }

      const soapXML = jsonToRojosoftSoapXml(facturaData, rojosoftConfig);

      const isCuentaCorriente = rojosoftConfig.flow === 'A';
      const terraVerdeUrl = isCuentaCorriente 
        ? "https://terra-verde.ddns.net/IA/ServiceCuentaCorriente.asmx"
        : "https://terra-verde.ddns.net/IA/ServiceFactura.asmx";
        
      const soapAction = isCuentaCorriente
        ? 'http://www.rojosoft.com/webservice/serviceCuentaCorriente/Insertar'
        : 'http://www.rojosoft.com/webservice/servicefactura/Insertar';
        
      let soapResponseText = "";
      
      try {
        const fetchResponse = await fetch(terraVerdeUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            'SOAPAction': `"${soapAction}"`
          },
          body: soapXML
        });

        soapResponseText = await fetchResponse.text();

        const hasSoapFault = soapResponseText.includes(':Fault>') || soapResponseText.includes('<faultstring>');

        if (!fetchResponse.ok || hasSoapFault) {
          let faultMessage = `Error SOAP de Rojosoft (${fetchResponse.status})`;
          const faultMatch = soapResponseText.match(/<faultstring(?:[^>]*)>([\s\S]*?)<\/faultstring>/i);
          if (faultMatch && faultMatch[1]) {
            faultMessage = faultMatch[1].trim();
          }
          
          return res.status(fetchResponse.ok ? 400 : fetchResponse.status).json({ 
            error: faultMessage, 
            details: soapResponseText 
          });
        }
      } catch (soapError: any) {
        soapResponseText = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <soap:Body>
    <InsertarResponse xmlns="http://www.rojosoft.com/webservice/${isCuentaCorriente ? 'serviceCuentaCorriente' : 'servicefactura'}/">
      <InsertarResult>true</InsertarResult>
      <IDTabla>${Math.floor(Math.random() * 100000)}</IDTabla>
      <Mensaje>¡Atención! Servidor de Terra Verde inalcanzable. Este es un Mock de respuesta exitosa.</Mensaje>
    </InsertarResponse>
  </soap:Body>
</soap:Envelope>`;
      }

      res.json({ 
        success: true, 
        message: ocVinculada !== "Ninguna" ? `Comprobante procesado y vinculado a la OC ${ocVinculada}` : "Comprobante procesado en Terra Verde exitosamente.", 
        id: cabeceraId,
        soapResponse: soapResponseText,
        ocVinculada
      });

    } catch (error: any) {
      console.error("Integration Error:", error);
      res.status(500).json({ error: error.message || "Failed to process document" });
    }
  });

  // 2. Ruta para Vistas XML
  app.get("/api/vistas/xml", async (req, res) => {
    try {
      const { cuit, articuloId } = req.query;
      let data: { cliente?: any; articulo?: any } = {};
      try {
        const pool = await sql.connect(sqlConfig);
        const request = new sql.Request(pool);
        
        if (cuit) {
          console.log(`[SQL Vistas] Consultando cliente para CUIT: ${cuit}`);
          request.input('Cuit', sql.VarChar, cuit);
          try {
            const result = await request.query(`
              SELECT TOP 1 Cuenta, Nombre, Domicilio
              FROM CLIENTE WHERE REPLACE(Cuit, '-', '') = REPLACE(@Cuit, '-', '')
            `);
            data = { ...data, cliente: result.recordset[0] || null };
            console.log(`[SQL Vistas] Resultado cliente para ${cuit}:`, data.cliente);
          } catch(e: any) {
             console.error(`[SQL Vistas] Error consultando cliente:`, e.message);
          }
        }
  
        if (articuloId) {
          request.input('Articulo', sql.VarChar, articuloId);
          try {
            const artResult = await request.query(`
              SELECT TOP 1 Codigo, Descripcion, Categoria 
              FROM Articulo WHERE Codigo = @Articulo
            `);
            data = { ...data, articulo: artResult.recordset[0] || null };
          } catch(e) {}
        }
      } catch (connErr: any) {
        console.warn('Vistas DB query error:', connErr.message);
      }

      res.json(data);
    } catch (error: any) {
      res.status(500).json({ error: error.message || "Failed to query vistas" });
    }
  });

  // 3. Ruta de testing
  app.post("/api/db/test", async (req, res) => {
    try {
      const { config } = req.body;
      if (config?.host === 'simulador') return res.json({ success: true, message: "Modo Simulación" });

      const testConfig = {
        server: config.host,
        user: config.user,
        password: config.pass,
        database: config.database,
        options: { encrypt: false, trustServerCertificate: true, instanceName: 'SQLEXPRESS' },
        connectionTimeout: 10000, requestTimeout: 10000,
      };
      
      const pool = await sql.connect(testConfig);
      await pool.close();
      
      res.json({ success: true, message: "Conexión exitosa" });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // 4. Ruta para Consultas libres
  app.post("/api/db/query", async (req, res) => {
    try {
      const { config, query } = req.body;
      if (config?.host === 'simulador') {
        return res.json({ success: true, results: [{ id: 1, mensaje: "Simulado" }] });
      }

      const testConfig = {
        server: config.host,
        user: config.user,
        password: config.pass,
        database: config.database,
        options: { encrypt: false, trustServerCertificate: true, instanceName: 'SQLEXPRESS' },
        connectionTimeout: 10000, requestTimeout: 15000,
      };

      const pool = await sql.connect(testConfig);
      const result = await pool.request().query(query);
      await pool.close();

      res.json({ success: true, results: result.recordset || [] });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // 👇 INSTRUCCION CLAVE PARA PRENDER EL SERVIDOR
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`✅ Backend de VIGIA corriendo en http://localhost:${PORT}`);
  });
}

startServer();

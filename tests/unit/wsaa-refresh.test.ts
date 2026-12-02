import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import forge from 'node-forge';
import { and, eq } from 'drizzle-orm';
import { WsaaClient } from '../../src/modules/arca/infrastructure/wsaa/wsaa-client.js';
import { InvoiceService, resetWsaaRefreshBackoff } from '../../src/modules/invoices/application/invoice-service.js';
import { EncryptionService } from '../../src/core/security/encryption.js';
import { getDatabase, closeDatabaseConnection } from '../../src/infrastructure/database/connection.js';
import { tenants } from '../../src/infrastructure/database/schema/tenants.js';
import { fiscalIdentities } from '../../src/infrastructure/database/schema/fiscal-identities.js';
import { fiscalCertificates } from '../../src/infrastructure/database/schema/fiscal-certificates.js';
import { wsaaAccessTickets } from '../../src/infrastructure/database/schema/wsaa-access-tickets.js';

const loginResponse = (token: string, expiresInMs: number) => {
  const ticket = `<?xml version="1.0" encoding="UTF-8"?><loginTicketResponse version="1.0"><header><generationTime>${new Date().toISOString()}</generationTime><expirationTime>${new Date(Date.now() + expiresInMs).toISOString()}</expirationTime></header><credentials><token>${token}</token><sign>firma-${token}</sign></credentials></loginTicketResponse>`;
  const escaped = ticket.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><loginCmsResponse><loginCmsReturn>${escaped}</loginCmsReturn></loginCmsResponse></soapenv:Body></soapenv:Envelope>`;
};

const alreadyAuthenticatedFault = `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault><faultcode>ns1:coe.alreadyAuthenticated</faultcode><faultstring>El CEE ya posee un TA valido para el acceso al WSN solicitado</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;

describe('WSAA: refresco en segundo plano y TA vigente', () => {
  let identityId: string;
  let privateKeyPem: string;
  let certificatePem: string;

  const insertTicket = (token: string, expiresInMs: number) =>
    getDatabase()
      .insert(wsaaAccessTickets)
      .values({
        fiscalIdentityId: identityId,
        service: 'wsfe',
        environment: 'homologation',
        token,
        sign: `firma-${token}`,
        generationTime: new Date(Date.now() - 11 * 3600000),
        expirationTime: new Date(Date.now() + expiresInMs)
      });

  const storedToken = async () => {
    const [row] = await getDatabase()
      .select({ token: wsaaAccessTickets.token })
      .from(wsaaAccessTickets)
      .where(and(eq(wsaaAccessTickets.fiscalIdentityId, identityId), eq(wsaaAccessTickets.service, 'wsfe')));
    return row?.token;
  };

  beforeAll(async () => {
    const db = getDatabase();
    const [tenant] = await db.insert(tenants).values({ name: 'WSAA Refresh', slug: `wsaa-refresh-${Date.now()}` }).returning();
    const [identity] = await db
      .insert(fiscalIdentities)
      .values({ tenantId: tenant!.id, cuit: '20301234568', businessName: 'WSAA Refresh S.A.', status: 'CONNECTED' })
      .returning();
    identityId = identity!.id;

    const keys = forge.pki.rsa.generateKeyPair({ bits: 1024 });
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date(Date.now() - 3600000);
    cert.validity.notAfter = new Date(Date.now() + 3600000);
    cert.setSubject([{ name: 'commonName', value: 'wsaa-refresh' }]);
    cert.setIssuer([{ name: 'commonName', value: 'wsaa-refresh' }]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    privateKeyPem = forge.pki.privateKeyToPem(keys.privateKey);
    certificatePem = forge.pki.certificateToPem(cert);

    const enc = EncryptionService.encrypt(privateKeyPem);
    await db.insert(fiscalCertificates).values({
      fiscalIdentityId: identityId,
      encryptedPrivateKey: enc.ciphertext,
      privateKeyIv: enc.iv,
      privateKeyAuthTag: enc.authTag,
      certificate: certificatePem,
      certificateFingerprint: 'dummy-refresh',
      validTo: new Date(Date.now() + 3600000),
      active: true
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    WsaaClient.resetAlreadyAuthBackoff();
    resetWsaaRefreshBackoff();
    await getDatabase().delete(wsaaAccessTickets).where(eq(wsaaAccessTickets.fiscalIdentityId, identityId));
  });

  afterAll(async () => {
    await getDatabase().delete(fiscalIdentities).where(eq(fiscalIdentities.id, identityId));
    await closeDatabaseConnection();
  });

  it('tras un "TA vigente" de WSAA, los pedidos siguientes no vuelven a intentar el login', async () => {
    await insertTicket('por-vencer', 5 * 60000);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(alreadyAuthenticatedFault, { status: 500 }));

    const first = await WsaaClient.getTicket(identityId, privateKeyPem, certificatePem);
    const second = await WsaaClient.getTicket(identityId, privateKeyPem, certificatePem);

    expect(first.token).toBe('por-vencer');
    expect(second.token).toBe('por-vencer');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('el refresco renueva un ticket ya vencido sin esperar a un comprobante', async () => {
    await insertTicket('vencido', -60000);
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(loginResponse('renovado', 12 * 3600000), { status: 200 })
    );

    await new InvoiceService().refreshExpiringWsaaTickets();

    expect(await storedToken()).toBe('renovado');
  });

  it('el refresco no toca un ticket con vida de sobra', async () => {
    await insertTicket('vigente', 6 * 3600000);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await new InvoiceService().refreshExpiringWsaaTickets();

    expect(await storedToken()).toBe('vigente');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('mientras WSAA diga que el TA sigue vigente, el refresco lo conserva', async () => {
    await insertTicket('por-vencer', 30_000);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(alreadyAuthenticatedFault, { status: 500 }));

    const res = await new InvoiceService().refreshExpiringWsaaTickets();

    expect(await storedToken()).toBe('por-vencer');
    expect(res.failed).toBe(0);
  });

  it('no intenta el login mientras al ticket le quede más de un minuto (WSAA lo rechazaría)', async () => {
    await insertTicket('quedan-5-min', 5 * 60000);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await new InvoiceService().refreshExpiringWsaaTickets();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('un ticket vencido hace más de 24 h queda para la emisión', async () => {
    await insertTicket('abandonado', -25 * 3600000);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await new InvoiceService().refreshExpiringWsaaTickets();

    expect(await storedToken()).toBe('abandonado');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

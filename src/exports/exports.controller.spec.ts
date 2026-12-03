import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ExportsController } from './exports.controller';
import { ExportsService } from './exports.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import type { UserAuthContext } from '../auth/interfaces/auth.interface';

describe('ExportsController', () => {
  let controller: ExportsController;
  let service: ExportsService;

  const mockExportsService = {
    requestExport: jest.fn(),
    getExportStatus: jest.fn(),
  };

  const mockAdmin: UserAuthContext = {
    id: 'admin-xyz',
    email: 'admin@example.com',
    name: 'Admin Test',
    roles: ['admin'],
    permissions: [],
    isTwoFactorEnabled: false,
  };

  const mockStandardUser: UserAuthContext = {
    id: 'user-xyz',
    email: 'user@example.com',
    name: 'User Test',
    roles: ['user'],
    permissions: [],
    isTwoFactorEnabled: false,
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ExportsController],
      providers: [
        {
          provide: ExportsService,
          useValue: mockExportsService,
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<ExportsController>(ExportsController);
    service = module.get<ExportsService>(ExportsService);
    jest.clearAllMocks();
  });

  it('debe estar definido', () => {
    expect(controller).toBeDefined();
  });

  it('requestExport debe encolar la exportación de usuarios para un administrador', async () => {
    const expectedResponse = {
      exportId: 'exp-99',
      status: 'pending',
      queueJobId: 'job-1',
    };
    mockExportsService.requestExport.mockResolvedValue(expectedResponse);

    const result = await controller.requestExport(mockAdmin, {
      title: 'Mi Exportación',
      format: 'csv',
      datasetType: 'users',
    });

    expect(result).toEqual(expectedResponse);
    expect(service.requestExport).toHaveBeenCalledWith(
      'admin-xyz',
      expect.objectContaining({ format: 'csv', datasetType: 'users' }),
    );
  });

  it('requestExport debe rechazar con ForbiddenException si un usuario estándar pide dataset de sistema', async () => {
    await expect(
      controller.requestExport(mockStandardUser, {
        title: 'Intento no autorizado',
        format: 'csv',
        datasetType: 'users',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('getStatus debe retornar el estado si pertenece al usuario o es admin', async () => {
    const statusData = {
      exportId: 'exp-99',
      userId: 'user-xyz',
      status: 'completed',
      fileUrl: '/api/files/view/exp-99.csv',
    };
    mockExportsService.getExportStatus.mockResolvedValue(statusData);

    const result = await controller.getStatus('exp-99', mockStandardUser);
    expect(result).toEqual(statusData);
    expect(service.getExportStatus).toHaveBeenCalledWith('exp-99');
  });

  it('getStatus debe rechazar con ForbiddenException si otro usuario estándar consulta una exportación ajena', async () => {
    mockExportsService.getExportStatus.mockResolvedValue({
      exportId: 'exp-admin',
      userId: 'admin-xyz',
      status: 'completed',
    });

    await expect(
      controller.getStatus('exp-admin', mockStandardUser),
    ).rejects.toThrow(ForbiddenException);
  });

  it('getStatus debe lanzar NotFoundException si la exportación no existe', async () => {
    mockExportsService.getExportStatus.mockResolvedValue(null);

    await expect(controller.getStatus('exp-inexistente')).rejects.toThrow(
      NotFoundException,
    );
  });
});


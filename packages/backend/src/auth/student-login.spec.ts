import * as bcrypt from 'bcryptjs';
import { AuthService } from './auth.service';

describe('student number login', () => {
  function fixture(users: any[]) {
    const database: any = { user: { findMany: jest.fn().mockResolvedValue(users) } };
    const service: any = new AuthService(database, {} as any, {} as any);
    service.generateTokens = jest.fn().mockResolvedValue({ accessToken: 'token' });
    return { database, service };
  }
  it.each([' 42611184 ', 'wangweirui080712', 'USER@example.com'])('accepts supported identifier %s', async account => {
    const { database, service } = fixture([{ id: 'student', password: await bcrypt.hash('TestPass123', 4) }]);
    await expect(service.login({ account, password: 'TestPass123' })).resolves.toEqual({ accessToken: 'token' });
    expect(database.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      deletedAt: null, OR: expect.arrayContaining([{ studentId: account.trim() }]),
    } }));
    expect(service.generateTokens).toHaveBeenCalledWith('student');
  });
  it.each([{ users: [] }, { users: [{ id: 'a', password: 'invalid' }] }, { users: [{ id: 'a' }, { id: 'b' }] }])('rejects absent, wrong password or ambiguous accounts', async ({ users }) => {
    const { service } = fixture(users);
    await expect(service.login({ account: '42611184', password: 'bad' })).rejects.toMatchObject({ status: 401 });
    expect(service.generateTokens).not.toHaveBeenCalled();
  });
});

import { expect, it, vi } from 'vitest';
import { createLoginCooldown } from './auth.js';

it('pauses automated login after a failure, backs off exponentially, and resets on success', async () => {
  let t = 1_000_000;
  const cooldown = createLoginCooldown(() => t);
  const login = vi.fn<() => Promise<string>>();

  login.mockRejectedValueOnce(new Error('bad password'));
  await expect(cooldown.run(login)).rejects.toThrow('bad password');
  // Within the 2 minute window the browser must not be launched again.
  t += 60_000;
  await expect(cooldown.run(login)).rejects.toThrow(/paused until .* after 1 failed/);
  expect(login).toHaveBeenCalledTimes(1);

  // After the window a second failure doubles the pause (4 min).
  t += 61_000;
  login.mockRejectedValueOnce(new Error('bad password'));
  await expect(cooldown.run(login)).rejects.toThrow('bad password');
  t += 3 * 60_000;
  await expect(cooldown.run(login)).rejects.toThrow(/paused/);
  expect(login).toHaveBeenCalledTimes(2);

  // Success clears the state.
  t += 2 * 60_000;
  login.mockResolvedValueOnce('token');
  await expect(cooldown.run(login)).resolves.toBe('token');
  login.mockRejectedValueOnce(new Error('again'));
  await expect(cooldown.run(login)).rejects.toThrow('again');
  t += 2 * 60_000 + 1;
  login.mockResolvedValueOnce('token2');
  await expect(cooldown.run(login)).resolves.toBe('token2');
});

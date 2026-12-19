import sys
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent / "harness-rematch"))
from head_protocol import decode_head, head_message


class HeadProtocol(unittest.TestCase):
    def test_exact_position_api_in_radians(self):
        self.assertEqual(decode_head({"api_id": 2004}, '{"pitch":0.45,"yaw":-1.1}'), (.45,-1.1))
        self.assertEqual(head_message("blue-1", 5, 20, (.45,-1.1)), {
            "kind": "pacmahs-sim-head-position", "id": "blue-1", "generation": 5,
            "tick": 20, "pitch": .45, "yaw": -1.1,
        })

    def test_is_not_move_velocity_timed_or_other_sdk_api(self):
        for api in (2001,2006,2043,2008,"2004",2004.0,True):
            self.assertIsNone(decode_head({"api_id":api}, '{"pitch":0.45,"yaw":0.0}'))

    def test_invalid_nonfinite_or_extra_payload(self):
        for payload in ('{}','null','[0,0]','{"pitch":true,"yaw":1.0}',
                        '{"pitch":NaN,"yaw":0}', '{"pitch":1e309,"yaw":0}',
                        '{"pitch":0.4,"yaw":0,"time_ms":100}',
                        '{"pitch":"0.4","yaw":0}', '{"pitch":' + '1'*400 + ',"yaw":0}'):
            with self.subTest(payload=payload):
                self.assertIsNone(decode_head({"api_id":2004}, payload))


if __name__=="__main__":
    unittest.main()

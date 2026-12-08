import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../hooks/use-toast';

// Opens a hospital's workspace as a Platform Superuser and goes to its dashboard.
export default function useOpenHospital() {
  const { openHospital } = useAuth();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [openingId, setOpeningId] = useState(null);

  const open = async (hospital) => {
    setOpeningId(hospital.id);
    try {
      await openHospital(hospital.id);
      navigate('/');
    } catch (err) {
      toast({ title: 'Could not open the workspace', description: err.message, variant: 'destructive' });
      setOpeningId(null);
    }
  };

  return { open, openingId };
}
